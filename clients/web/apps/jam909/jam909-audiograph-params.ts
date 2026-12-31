import type { AudioGraphParameters, AudioParameterDefinition } from '../shared/types.ts';

export interface NumericParamDef extends AudioParameterDefinition {
  value: number;
  range: {
    min: number;
    max: number;
    step?: number;
    displayValueMultiplier?: number;
    displayValueUnit?: string;
  };
}

export interface OptionParamDef<T extends string = string> extends AudioParameterDefinition {
  value: T;
  options: T[];
  optionNames: string[];
}

export interface DrumCommonParams {
  level: NumericParamDef;
  drive: NumericParamDef;
  reverb: NumericParamDef;
  decay: NumericParamDef;
  [key: string]: AudioParameterDefinition;
}

export interface TunedDrumParams extends DrumCommonParams {
  tune: NumericParamDef;
}

export interface BassDrumParams extends TunedDrumParams {
  pitchDecay: NumericParamDef;
}

export interface Jam909Parameters extends AudioGraphParameters {
  reverb: {
    preDelay: NumericParamDef;
    decay: NumericParamDef;
    [key: string]: AudioParameterDefinition;
  };
  distortion: {
    distortion: NumericParamDef;
    oversample: OptionParamDef<'none' | '2x' | '4x'>;
    [key: string]: AudioParameterDefinition;
  };
  multibandCompressor: {
    lowFrequency: NumericParamDef;
    highFrequency: NumericParamDef;
    lowThreshold: NumericParamDef;
    midThreshold: NumericParamDef;
    highThreshold: NumericParamDef;
    lowAttack: NumericParamDef;
    lowRelease: NumericParamDef;
    lowRatio: NumericParamDef;
    lowKnee: NumericParamDef;
    midAttack: NumericParamDef;
    midRelease: NumericParamDef;
    midRatio: NumericParamDef;
    midKnee: NumericParamDef;
    highAttack: NumericParamDef;
    highRelease: NumericParamDef;
    highRatio: NumericParamDef;
    highKnee: NumericParamDef;
    [key: string]: AudioParameterDefinition;
  };
  compressor: {
    threshold: NumericParamDef;
    knee: NumericParamDef;
    ratio: NumericParamDef;
    attack: NumericParamDef;
    release: NumericParamDef;
    [key: string]: AudioParameterDefinition;
  };
  limiter: {
    threshold: NumericParamDef;
    makeup: NumericParamDef;
    [key: string]: AudioParameterDefinition;
  };
  BD: BassDrumParams;
  SD: TunedDrumParams;
  CP: DrumCommonParams;
  LT: TunedDrumParams;
  MT: TunedDrumParams;
  HT: TunedDrumParams;
  CH: TunedDrumParams;
  OH: TunedDrumParams;
  RS: TunedDrumParams;
  RC: TunedDrumParams;
}

export const parameters: Jam909Parameters = {
  BD: {
    level: {
      value: 1,
      deviceParameter: 'level',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    drive: {
      value: 1,
      deviceParameter: 'distortion',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    reverb: {
      value: 0,
      deviceParameter: 'reverb',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    decay: {
      value: 0.5,
      deviceParameter: 'envelope.decay',
      range: {
        min: 0.01,
        max: 0.5,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    tune: {
      value: 186.24,
      deviceParameter: 'detune.value',
      range: {
        min: -2400,
        max: 1200,
        displayValueUnit: 'ct',
      },
    },
    pitchDecay: {
      value: 0.1,
      deviceParameter: 'pitchDecay',
      range: {
        min: 0.01,
        max: 0.1,
      },
    },
  },

  SD: {
    level: {
      value: 1,
      deviceParameter: 'level',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    drive: {
      value: 0.8391,
      deviceParameter: 'distortion',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    reverb: {
      value: 0.2596,
      deviceParameter: 'reverb',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    decay: {
      value: 0.01566,
      deviceParameter: 'bodySynth.envelope.decay',
      range: {
        min: 0.01,
        max: 0.5,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    tune: {
      value: -648.96,
      deviceParameter: 'bodySynth.detune.value',
      range: {
        min: -2400,
        max: 1200,
        displayValueUnit: 'ct',
      },
    },
  },

  CP: {
    level: {
      value: 0,
      deviceParameter: 'level',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    drive: {
      value: 0.3628,
      deviceParameter: 'distortion',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    reverb: {
      value: 0.5,
      deviceParameter: 'reverb',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    decay: {
      value: 0.16271,
      deviceParameter: 'envelope.decay',
      range: {
        min: 0.01,
        max: 0.5,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
  },

  LT: {
    level: {
      value: 1,
      deviceParameter: 'level',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    drive: {
      value: 1,
      deviceParameter: 'distortion',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    reverb: {
      value: 0.3214,
      deviceParameter: 'reverb',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    decay: {
      value: 1,
      deviceParameter: 'decay',
      range: {
        min: 0.1,
        max: 1,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    tune: {
      value: 0.19,
      deviceParameter: 'tune',
      range: {
        min: 0.1,
        max: 0.6,
      },
    },
  },

  MT: {
    level: {
      value: 1,
      deviceParameter: 'level',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    drive: {
      value: 0.5477,
      deviceParameter: 'distortion',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    reverb: {
      value: 0.3293,
      deviceParameter: 'reverb',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    decay: {
      value: 0.64456,
      deviceParameter: 'decay',
      range: {
        min: 0.1,
        max: 1,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    tune: {
      value: 0.25,
      deviceParameter: 'tune',
      range: {
        min: 0.1,
        max: 0.6,
      },
    },
  },

  HT: {
    level: {
      value: 1,
      deviceParameter: 'level',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    drive: {
      value: 0.5652,
      deviceParameter: 'distortion',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    reverb: {
      value: 0.2696,
      deviceParameter: 'reverb',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    decay: {
      value: 0.69792,
      deviceParameter: 'decay',
      range: {
        min: 0.1,
        max: 1,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    tune: {
      value: 0.44,
      deviceParameter: 'tune',
      range: {
        min: 0.1,
        max: 0.6,
      },
    },
  },

  CH: {
    level: {
      value: 0,
      deviceParameter: 'level',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    drive: {
      value: 0.4725,
      deviceParameter: 'distortion',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    reverb: {
      value: 0.3976,
      deviceParameter: 'reverb',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    decay: {
      value: 0.03974,
      deviceParameter: 'envelope.decay',
      range: {
        min: 0.02,
        max: 0.2,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    tune: {
      value: -146.77,
      deviceParameter: 'detune.value',
      range: {
        min: -1200,
        max: 1200,
        displayValueUnit: 'ct',
      },
    },
  },

  OH: {
    level: {
      value: 0,
      deviceParameter: 'level',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    drive: {
      value: 0.5177,
      deviceParameter: 'distortion',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    reverb: {
      value: 0,
      deviceParameter: 'reverb',
      range: {
        min: 0,
        max: 5,
        displayValueMultiplier: 100,
      },
    },
    decay: {
      value: 0.24967,
      deviceParameter: 'envelope.decay',
      range: {
        min: 0.05,
        max: 0.4,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    tune: {
      value: -271.15,
      deviceParameter: 'detune.value',
      range: {
        min: -1200,
        max: 1200,
        displayValueUnit: 'ct',
      },
    },
  },

  RS: {
    level: {
      value: 1,
      deviceParameter: 'level',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    drive: {
      value: 0.6286,
      deviceParameter: 'distortion',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    reverb: {
      value: 0.5,
      deviceParameter: 'reverb',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    decay: {
      value: 0.01856,
      deviceParameter: 'decay',
      range: {
        min: 0.001,
        max: 0.03,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    tune: {
      value: -471.04,
      deviceParameter: 'tune',
      range: {
        min: -600,
        max: 600,
        displayValueUnit: 'ct',
      },
    },
  },

  RC: {
    level: {
      value: 0,
      deviceParameter: 'level',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    drive: {
      value: 0.6757,
      deviceParameter: 'distortion',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    reverb: {
      value: 0.9238,
      deviceParameter: 'reverb',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
      },
    },
    decay: {
      value: 4,
      deviceParameter: 'decay',
      range: {
        min: 0.1,
        max: 4,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    tune: {
      value: 1.49,
      deviceParameter: 'tune',
      range: {
        min: 0.5,
        max: 2,
      },
    },
  },

  reverb: {
    preDelay: {
      value: 0.09273,
      deviceParameter: 'preDelay',
      range: {
        min: 0,
        max: 0.2,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    decay: {
      value: 0.14202,
      deviceParameter: 'decay',
      midiControlMapping: 91,
      range: {
        min: 0.001,
        max: 1,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
  },

  distortion: {
    distortion: {
      value: 0.5518,
      deviceParameter: 'distortion',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
        displayValueUnit: '%',
      },
    },
    oversample: {
      value: 'none',
      deviceParameter: 'oversample',
      options: ['none', '2x', '4x'],
      optionNames: ['none', '2x', '4x'],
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
      value: -50.32,
      deviceParameter: 'threshold.value',
      range: {
        min: -90,
        max: 0,
        displayValueUnit: 'db',
      },
    },
    knee: {
      value: 23.39,
      deviceParameter: 'knee.value',
      range: {
        min: 0,
        max: 40,
      },
    },
    ratio: {
      value: 10.51,
      deviceParameter: 'ratio.value',
      range: {
        min: 1,
        max: 20,
      },
    },
    attack: {
      value: 0.02987,
      deviceParameter: 'attack.value',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    release: {
      value: 0.07396,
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
      value: -20.19,
      deviceParameter: 'threshold.value',
      range: {
        min: -30,
        max: 0,
        displayValueUnit: 'db',
      },
    },
    makeup: {
      value: 1,
      deviceParameter: 'makeup',
      range: {
        min: 1,
        max: 10,
      },
    },
  },
};
