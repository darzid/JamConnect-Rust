import type { AudioGraphParameters, AudioParameterDefinition } from '../shared/types.ts';

function formatMusicalDivision(option: string): string {
  if (option.endsWith('m')) {
    return option.replace('m', '/1');
  }
  if (option.endsWith('t')) {
    return `1/${option}`;
  }
  return `1/${option.replace('n', '')}`;
}

const lfoRateOptions = [
  '16t',
  '16n',
  '8t',
  '16n.',
  '8n',
  '4t',
  '8n.',
  '4n',
  '2t',
  '4n.',
  '2n',
  '2n.',
  '1m',
  '2m',
  '3m',
  '4m',
  '128m',
];
const lfoRateOptionNames = lfoRateOptions.map(formatMusicalDivision);

const delayTimeOptions = [
  '16t',
  '32n.',
  '16n',
  '8t',
  '16n.',
  '8n',
  '4t',
  '8n.',
  '4n',
  '2t',
  '4n.',
  '2n',
  '2n.',
  '1m',
  '2m',
  '3m',
  '4m',
];
const delayTimeOptionNames = delayTimeOptions.map(formatMusicalDivision);

export interface Jam303Parameters extends AudioGraphParameters {
  tb303: {
    tune: AudioParameterDefinition;
    cutoff: AudioParameterDefinition;
    resonance: AudioParameterDefinition;
    envMod: AudioParameterDefinition;
    decay: AudioParameterDefinition;
    accent: AudioParameterDefinition;
    waveform: AudioParameterDefinition;
  };
  cutoffLfo: {
    amount: AudioParameterDefinition;
    phase: AudioParameterDefinition;
    rate: AudioParameterDefinition;
  };
  resonanceLfo: {
    amount: AudioParameterDefinition;
    phase: AudioParameterDefinition;
    rate: AudioParameterDefinition;
  };
  delay: {
    rate: AudioParameterDefinition;
    feedback: AudioParameterDefinition;
    amount: AudioParameterDefinition;
  };
  distortion: {
    oversample: AudioParameterDefinition;
    drive: AudioParameterDefinition;
    dryWet: AudioParameterDefinition;
  };
  multibandCompressor: {
    lowFrequency: AudioParameterDefinition;
    highFrequency: AudioParameterDefinition;
    lowThreshold: AudioParameterDefinition;
    midThreshold: AudioParameterDefinition;
    highThreshold: AudioParameterDefinition;
    lowAttack: AudioParameterDefinition;
    lowRelease: AudioParameterDefinition;
    lowRatio: AudioParameterDefinition;
    lowKnee: AudioParameterDefinition;
    midAttack: AudioParameterDefinition;
    midRelease: AudioParameterDefinition;
    midRatio: AudioParameterDefinition;
    midKnee: AudioParameterDefinition;
    highAttack: AudioParameterDefinition;
    highRelease: AudioParameterDefinition;
    highRatio: AudioParameterDefinition;
    highKnee: AudioParameterDefinition;
  };
  compressor: {
    threshold: AudioParameterDefinition;
    knee: AudioParameterDefinition;
    ratio: AudioParameterDefinition;
    attack: AudioParameterDefinition;
    release: AudioParameterDefinition;
  };
  limiter: {
    threshold: AudioParameterDefinition;
    makeup: AudioParameterDefinition;
  };
}

export const parameters: Jam303Parameters = {
  tb303: {
    tune: {
      value: 0,
      deviceParameter: 'oscillator.detune.value',
      midiControlMapping: 94,
      range: {
        min: -1200,
        max: 1200,
        step: 1,
        displayValueUnit: 'ct',
      },
    },
    cutoff: {
      value: 400,
      deviceParameter: 'filterEnvelope.baseFrequency',
      midiControlMapping: 74,
      range: {
        min: 100,
        max: 8000,
        displayValueUnit: 'Hz',
      },
    },
    resonance: {
      value: 7,
      deviceParameter: 'filter.Q.value',
      midiControlMapping: 71,
      range: {
        min: 1,
        max: 20,
      },
    },
    envMod: {
      value: 0,
      deviceParameter: 'envMod',
      midiControlMapping: 1,
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
        displayValueUnit: '%',
      },
    },
    decay: {
      value: 0.3,
      deviceParameter: 'decay',
      midiControlMapping: 80,
      range: {
        min: 0.1,
        max: 1.2,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    accent: {
      value: 0.8,
      deviceParameter: 'accent',
      midiControlMapping: 11,
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
        displayValueUnit: '%',
      },
    },
    waveform: {
      value: 'sawtooth',
      deviceParameter: 'oscillator.type',
      options: ['sawtooth', 'square'],
      optionNames: ['sawtooth', 'square'],
    },
  },

  cutoffLfo: {
    amount: {
      value: 0,
      deviceParameter: 'amount',
      range: {
        min: 0,
        max: 1,
      },
    },
    phase: {
      value: 0,
      deviceParameter: 'phase',
      range: {
        min: 0,
        max: 360,
        displayValueUnit: 'deg',
      },
    },
    rate: {
      value: '4n',
      deviceParameter: 'frequency.value',
      options: lfoRateOptions,
      optionNames: lfoRateOptionNames,
    },
  },

  resonanceLfo: {
    amount: {
      value: 0,
      deviceParameter: 'amount',
      range: {
        min: 0,
        max: 1,
      },
    },
    phase: {
      value: 0,
      deviceParameter: 'phase',
      range: {
        min: 0,
        max: 360,
        displayValueUnit: 'deg',
      },
    },
    rate: {
      value: '4n',
      deviceParameter: 'frequency.value',
      options: lfoRateOptions,
      optionNames: lfoRateOptionNames,
    },
  },

  delay: {
    rate: {
      value: '8n.',
      deviceParameter: 'delayTime.value',
      options: delayTimeOptions,
      optionNames: delayTimeOptionNames,
    },
    feedback: {
      value: 0.3,
      deviceParameter: 'feedback.value',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
        displayValueUnit: '%',
      },
    },
    amount: {
      value: 0.25,
      deviceParameter: 'wet.value',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
        displayValueUnit: '%',
      },
    },
  },

  distortion: {
    oversample: {
      value: 'none',
      deviceParameter: 'oversample',
      options: ['none', '2x', '4x'],
      optionNames: ['none', '2x', '4x'],
    },
    drive: {
      value: 0.35,
      deviceParameter: 'distortion',
      midiControlMapping: 77,
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
        displayValueUnit: '%',
      },
    },
    dryWet: {
      value: 0.6,
      deviceParameter: 'wet.value',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
        displayValueUnit: '%',
      },
    },
  },

  multibandCompressor: {
    lowFrequency: {
      value: 200,
      deviceParameter: 'lowFrequency.value',
      range: {
        min: 100,
        max: 500,
        displayValueUnit: 'Hz',
      },
    },
    highFrequency: {
      value: 2000,
      deviceParameter: 'highFrequency.value',
      range: {
        min: 600,
        max: 15000,
        displayValueUnit: 'Hz',
      },
    },
    lowThreshold: {
      value: 0,
      deviceParameter: 'low.threshold.value',
      range: {
        min: -100,
        max: 0,
        displayValueUnit: 'db',
      },
    },
    midThreshold: {
      value: 0,
      deviceParameter: 'mid.threshold.value',
      range: {
        min: -100,
        max: 0,
        displayValueUnit: 'db',
      },
    },
    highThreshold: {
      value: -12,
      deviceParameter: 'high.threshold.value',
      range: {
        min: -100,
        max: 0,
        displayValueUnit: 'db',
      },
    },
    lowAttack: {
      value: 0.012,
      deviceParameter: 'low.attack.value',
      range: {
        min: 0.0001,
        max: 0.1,
        step: 0.0001,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    lowRelease: {
      value: 0.18,
      deviceParameter: 'low.release.value',
      range: {
        min: 0.01,
        max: 1,
        step: 0.005,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    lowRatio: {
      value: 4,
      deviceParameter: 'low.ratio.value',
      range: {
        min: 1,
        max: 20,
        step: 0.1,
      },
    },
    lowKnee: {
      value: 6,
      deviceParameter: 'low.knee.value',
      range: {
        min: 0,
        max: 24,
        step: 0.5,
      },
    },
    midAttack: {
      value: 0.008,
      deviceParameter: 'mid.attack.value',
      range: {
        min: 0.0001,
        max: 0.1,
        step: 0.0001,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    midRelease: {
      value: 0.15,
      deviceParameter: 'mid.release.value',
      range: {
        min: 0.01,
        max: 1,
        step: 0.005,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    midRatio: {
      value: 3,
      deviceParameter: 'mid.ratio.value',
      range: {
        min: 1,
        max: 20,
        step: 0.1,
      },
    },
    midKnee: {
      value: 4,
      deviceParameter: 'mid.knee.value',
      range: {
        min: 0,
        max: 24,
        step: 0.5,
      },
    },
    highAttack: {
      value: 0.004,
      deviceParameter: 'high.attack.value',
      range: {
        min: 0.0001,
        max: 0.1,
        step: 0.0001,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    highRelease: {
      value: 0.11,
      deviceParameter: 'high.release.value',
      range: {
        min: 0.01,
        max: 1,
        step: 0.005,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    highRatio: {
      value: 2.5,
      deviceParameter: 'high.ratio.value',
      range: {
        min: 1,
        max: 20,
        step: 0.1,
      },
    },
    highKnee: {
      value: 3,
      deviceParameter: 'high.knee.value',
      range: {
        min: 0,
        max: 24,
        step: 0.5,
      },
    },
  },

  compressor: {
    threshold: {
      value: 0,
      deviceParameter: 'threshold.value',
      range: {
        min: -90,
        max: 0,
        displayValueUnit: 'db',
      },
    },
    knee: {
      value: 0,
      deviceParameter: 'knee.value',
      range: {
        min: 0,
        max: 40,
      },
    },
    ratio: {
      value: 1,
      deviceParameter: 'ratio.value',
      range: {
        min: 1,
        max: 20,
      },
    },
    attack: {
      value: 1,
      deviceParameter: 'attack.value',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    release: {
      value: 1,
      deviceParameter: 'release.value',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
  },

  limiter: {
    threshold: {
      value: -1,
      deviceParameter: 'threshold.value',
      range: {
        min: -30,
        max: 0,
        displayValueUnit: 'db',
      },
    },
    makeup: {
      value: 2,
      deviceParameter: 'makeup',
      range: {
        min: 1,
        max: 10,
      },
    },
  },
};
