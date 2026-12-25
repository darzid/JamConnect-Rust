import type { AudioGraphParameters } from '../shared/types.ts';

/**
 * Audio graph parameter map for JamBASS (~29 synth & kick parameters, well
 * within `ParameterCcBridge`'s 128-CC slot budget).
 */
export const jamBassParameters: AudioGraphParameters = {
  synth: {
    waveform: {
      deviceParameter: 'waveform',
      value: 'sawtooth',
      options: ['sawtooth', 'square', 'fatsawtooth'],
    },
    fatSpread: {
      deviceParameter: 'fatSpread',
      value: 18,
      range: { min: 2, max: 60, step: 1, displayValueUnit: ' cents' },
    },
    subMix: {
      deviceParameter: 'subMix',
      value: 32,
      range: { min: 0, max: 100, step: 1, displayValueUnit: '%' },
    },
    phaseRetrig: {
      deviceParameter: 'phaseRetrig',
      value: true,
      boolean: true,
    },
    cutoff: {
      deviceParameter: 'cutoff',
      value: 135,
      range: { min: 40, max: 1000, step: 1, displayValueUnit: ' Hz' },
      midiControlMapping: 74,
    },
    resonance: {
      deviceParameter: 'resonance',
      value: 4.5,
      range: { min: 0.5, max: 15, step: 0.1 },
      midiControlMapping: 71,
    },
    envAmt: {
      deviceParameter: 'envAmt',
      value: 2400,
      range: { min: 0, max: 4800, step: 10, displayValueUnit: ' Hz' },
    },
    fltDecay: {
      deviceParameter: 'fltDecay',
      value: 82,
      range: { min: 15, max: 400, step: 1, displayValueUnit: ' ms' },
    },
    accentBoost: {
      deviceParameter: 'accentBoost',
      value: 35,
      range: { min: 0, max: 100, step: 1, displayValueUnit: '%' },
    },
    ampAttack: {
      deviceParameter: 'ampAttack',
      value: 2,
      range: { min: 1, max: 30, step: 1, displayValueUnit: ' ms' },
      midiControlMapping: 73,
    },
    ampDecay: {
      deviceParameter: 'ampDecay',
      value: 125,
      range: { min: 20, max: 350, step: 1, displayValueUnit: ' ms' },
      midiControlMapping: 75,
    },
    ampSustain: {
      deviceParameter: 'ampSustain',
      value: 0.2,
      range: { min: 0, max: 1, step: 0.01 },
    },
    ampRelease: {
      deviceParameter: 'ampRelease',
      value: 22,
      range: { min: 5, max: 200, step: 1, displayValueUnit: ' ms' },
      midiControlMapping: 72,
    },
    drive: {
      deviceParameter: 'drive',
      value: 18,
      range: { min: 0, max: 100, step: 1, displayValueUnit: '%' },
    },
    hpf: {
      deviceParameter: 'hpf',
      value: 30,
      range: { min: 20, max: 80, step: 1, displayValueUnit: ' Hz' },
    },
    midCut: {
      deviceParameter: 'midCut',
      value: -3.5,
      range: { min: -12, max: 0, step: 0.5, displayValueUnit: ' dB' },
    },
    bassVol: {
      deviceParameter: 'bassVol',
      value: -1.5,
      range: { min: -24, max: 6, step: 0.5, displayValueUnit: ' dB' },
      midiControlMapping: 7,
    },
    scEnabled: {
      deviceParameter: 'scEnabled',
      value: true,
      boolean: true,
    },
    scDepth: {
      deviceParameter: 'scDepth',
      value: 85,
      range: { min: 0, max: 100, step: 1, displayValueUnit: '%' },
    },
    scAttack: {
      deviceParameter: 'scAttack',
      value: 2.0,
      range: { min: 0.5, max: 50.0, step: 0.5, displayValueUnit: ' ms' },
    },
    scHold: {
      deviceParameter: 'scHold',
      value: 15,
      range: { min: 0, max: 100, step: 1, displayValueUnit: ' ms' },
    },
    scRelease: {
      deviceParameter: 'scRelease',
      value: 75,
      range: { min: 10, max: 250, step: 1, displayValueUnit: ' ms' },
    },
    scCurve: {
      deviceParameter: 'scCurve',
      value: 'exponential',
      options: ['exponential', 'linear'],
    },
    startPhase: {
      deviceParameter: 'startPhase',
      value: 0,
      range: { min: 0, max: 360, step: 1, displayValueUnit: '°' },
    },
    microDelay: {
      deviceParameter: 'microDelay',
      value: 0.0,
      range: { min: 0, max: 20, step: 0.05, displayValueUnit: ' ms' },
    },
    phaseInvert: {
      deviceParameter: 'phaseInvert',
      value: false,
      boolean: true,
    },
  },
  kick: {
    kickVol: {
      deviceParameter: 'kickVol',
      value: -2.0,
      range: { min: -24, max: 6, step: 0.5, displayValueUnit: ' dB' },
    },
    kickPunch: {
      deviceParameter: 'kickPunch',
      value: 65,
      range: { min: 0, max: 100, step: 1, displayValueUnit: '%' },
    },
    kickDecay: {
      deviceParameter: 'kickDecay',
      value: 36,
      range: { min: 15, max: 80, step: 1, displayValueUnit: ' ms' },
    },
  },
};
