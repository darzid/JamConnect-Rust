import type { AudioGraphParameters, AudioParameterDefinition } from '../shared/types.ts';
import { TRACK_SHORTS } from './constants.ts';

const FILTER_MODES = ['lowpass', 'bandpass', 'highpass'];
const ROLL_RATES = ['1', '2', '3', '4'];

function buildTrackParams(): Record<string, AudioParameterDefinition> {
  return {
    pitch: {
      deviceParameter: 'pitch',
      range: { min: -12, max: 12, step: 1 },
    },
    decay: {
      deviceParameter: 'decay',
      range: { min: 0.08, max: 1.0 },
    },
    reverse: {
      deviceParameter: 'reverse',
      boolean: true,
    },
    drive: {
      deviceParameter: 'drive',
      range: { min: 0, max: 1 },
    },
    crush: {
      deviceParameter: 'crush',
      range: { min: 0, max: 1 },
    },
    delaySend: {
      deviceParameter: 'delaySend',
      range: { min: 0, max: 1 },
    },
    reverbSend: {
      deviceParameter: 'reverbSend',
      range: { min: 0, max: 1 },
    },
    volume: {
      deviceParameter: 'volume',
      range: { min: 0, max: 1 },
    },
  };
}

/**
 * Complete JamBREAKZ synth, track FX, fills, and master bus parameter registry.
 * Total parameters: 13 (master) + 13 (voice) + 6 * 8 (tracks) = 74 <= 128 CC slots.
 */
export const jambreakzParameters: AudioGraphParameters = {
  master: {
    delayFb: {
      deviceParameter: 'masterDelayFb',
      range: { min: 0, max: 0.85 },
    },
    reverbMix: {
      deviceParameter: 'masterReverbMix',
      range: { min: 0, max: 1 },
      midiControlMapping: 91,
    },
    punch: {
      deviceParameter: 'masterPunch',
      range: { min: 0, max: 1 },
    },
    compKnee: {
      deviceParameter: 'masterCompKnee',
      range: { min: 0, max: 40, step: 1 },
    },
    compRatio: {
      deviceParameter: 'masterCompRatio',
      range: { min: 1, max: 20, step: 1 },
    },
    compAttack: {
      deviceParameter: 'masterCompAttack',
      range: { min: 0.001, max: 1 },
    },
    compRelease: {
      deviceParameter: 'masterCompRelease',
      range: { min: 0, max: 1 },
    },
    fillFilterOn: {
      deviceParameter: 'fillFilterOn',
      boolean: true,
    },
    fillFilterMode: {
      deviceParameter: 'fillFilterMode',
      options: FILTER_MODES,
    },
    fillFilterCutoff: {
      deviceParameter: 'fillFilterCutoff',
      range: { min: 40, max: 18000 },
    },
    fillFilterQ: {
      deviceParameter: 'fillFilterQ',
      range: { min: 0.5, max: 14 },
    },
    allRollRate: {
      deviceParameter: 'allRollRate',
      options: ROLL_RATES,
    },
    fillVerbMaxWet: {
      deviceParameter: 'fillVerbMaxWet',
      range: { min: 0.15, max: 1 },
    },
  },
  voice: {
    pitch: {
      deviceParameter: 'pitch',
      range: { min: 28, max: 900 },
    },
    wave: {
      deviceParameter: 'wave',
      range: { min: 0, max: 1 },
    },
    bendAmt: {
      deviceParameter: 'bendAmt',
      range: { min: 0, max: 8 },
    },
    bendDec: {
      deviceParameter: 'bendDec',
      range: { min: 0.01, max: 0.35 },
    },
    ampDec: {
      deviceParameter: 'ampDec',
      range: { min: 0.03, max: 0.9 },
    },
    noiseLvl: {
      deviceParameter: 'noiseLvl',
      range: { min: 0, max: 1 },
    },
    noiseColor: {
      deviceParameter: 'noiseColor',
      range: { min: 0, max: 1 },
    },
    noiseDec: {
      deviceParameter: 'noiseDec',
      range: { min: 0.015, max: 0.6 },
    },
    click: {
      deviceParameter: 'click',
      range: { min: 0, max: 1 },
    },
    cutoff: {
      deviceParameter: 'cutoff',
      range: { min: 120, max: 14000 },
    },
    res: {
      deviceParameter: 'res',
      range: { min: 0.5, max: 14 },
    },
    modDepth: {
      deviceParameter: 'modDepth',
      range: { min: 0, max: 1 },
    },
    filterMode: {
      deviceParameter: 'filterMode',
      options: FILTER_MODES,
    },
  },
};

for (const short of TRACK_SHORTS) {
  jambreakzParameters[short] = buildTrackParams();
}
