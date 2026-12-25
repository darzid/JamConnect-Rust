import { AudioGraphBase } from '../shared/audiograph-base.ts';
import type {
  AudioDeviceLike,
  AudioGraphParameters,
  AudioParameterDefinition,
} from '../shared/types.ts';

interface NumericParamDef extends AudioParameterDefinition {
  value: number;
  range: {
    min: number;
    max: number;
    displayValueMultiplier?: number;
    displayValueUnit?: string;
  };
}

interface OptionParamDef extends AudioParameterDefinition {
  value: string;
  options: string[];
  optionNames: string[];
}

interface EnvelopeParams {
  attack: NumericParamDef;
  decay: NumericParamDef;
  sustain: NumericParamDef;
  release: NumericParamDef;
  [key: string]: AudioParameterDefinition;
}

export interface JamFMParameters extends AudioGraphParameters {
  synth: {
    harmonicity: NumericParamDef;
    'mod-amount': NumericParamDef;
    [key: string]: AudioParameterDefinition;
  };
  adsr: EnvelopeParams;
  modEnv: EnvelopeParams;
  filter: {
    type: OptionParamDef;
    cutoff: NumericParamDef;
    resonance: NumericParamDef;
    rolloff: OptionParamDef;
    [key: string]: AudioParameterDefinition;
  };
  filterLfo: {
    amount: NumericParamDef;
    rate: OptionParamDef;
    [key: string]: AudioParameterDefinition;
  };
  distortion: {
    distortion: NumericParamDef;
    dryWet: NumericParamDef;
    [key: string]: AudioParameterDefinition;
  };
  chorus: {
    rate: NumericParamDef;
    feedback: NumericParamDef;
    depth: NumericParamDef;
    dryWet: NumericParamDef;
    [key: string]: AudioParameterDefinition;
  };
  delay: {
    feedback: NumericParamDef;
    dryWet: NumericParamDef;
    time: OptionParamDef;
    [key: string]: AudioParameterDefinition;
  };
  reverb: {
    preDelay: NumericParamDef;
    decay: NumericParamDef;
    dryWet: NumericParamDef;
    [key: string]: AudioParameterDefinition;
  };
}

export const jamFmParameters: JamFMParameters = {
  synth: {
    harmonicity: {
      value: 1,
      deviceParameter: 'harmonicity.value',
      midiControlMapping: 70,
      range: {
        min: 1,
        max: 6,
      },
    },
    'mod-amount': {
      value: 0,
      deviceParameter: 'modulationIndex.value',
      midiControlMapping: 1,
      range: {
        min: 0,
        max: 12,
      },
    },
  },

  adsr: {
    attack: {
      value: 0.2,
      deviceParameter: 'attack',
      midiControlMapping: 73,
      range: {
        min: 0.01,
        max: 1,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    decay: {
      value: 0.5,
      deviceParameter: 'decay',
      midiControlMapping: 80,
      range: {
        min: 0.1,
        max: 1.2,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    sustain: {
      value: 0.5,
      deviceParameter: 'sustain',
      midiControlMapping: 64,
      range: {
        min: 0,
        max: 1,
        displayValueUnit: 'db',
      },
    },
    release: {
      value: 0.5,
      deviceParameter: 'release',
      midiControlMapping: 72,
      range: {
        min: 0.1,
        max: 1.2,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
  },

  modEnv: {
    attack: {
      value: 0.2,
      deviceParameter: 'attack',
      range: {
        min: 0.01,
        max: 1,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    decay: {
      value: 0.5,
      deviceParameter: 'decay',
      range: {
        min: 0.1,
        max: 1.2,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    sustain: {
      value: 0.5,
      deviceParameter: 'sustain',
      range: {
        min: 0,
        max: 1,
        displayValueUnit: 'db',
      },
    },
    release: {
      value: 0.5,
      deviceParameter: 'release',
      range: {
        min: 0.1,
        max: 1.2,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
  },

  filter: {
    cutoff: {
      value: 400,
      deviceParameter: 'frequency.value',
      midiControlMapping: 74,
      range: {
        min: 250,
        max: 2800,
        displayValueUnit: 'Hz',
      },
    },
    type: {
      value: 'lowpass',
      deviceParameter: 'type',
      options: ['lowpass', 'highpass'],
      optionNames: ['LP', 'HP'],
    },
    resonance: {
      value: 7,
      deviceParameter: 'Q.value',
      midiControlMapping: 71,
      range: {
        min: 1,
        max: 20,
      },
    },
    rolloff: {
      value: '-12',
      deviceParameter: 'rolloff',
      options: ['-12', '-24'],
      optionNames: ['-12', '-24'],
    },
  },

  filterLfo: {
    amount: {
      value: 0.5,
      deviceParameter: 'amplitude.value',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
        displayValueUnit: '%',
      },
    },
    rate: {
      value: '2n.',
      deviceParameter: 'frequency.value',
      options: ['16n.', '16n', '8n.', '8n', '4n.', '4n', '2n.', '2n', '1n'],
      optionNames: ['1/16.', '1/16', '1/8.', '1/8', '1/4.', '1/4', '1/2.', '1/2', '1/1'],
    },
  },

  distortion: {
    distortion: {
      value: 0,
      deviceParameter: 'distortion',
      midiControlMapping: 12,
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
        displayValueUnit: '%',
      },
    },
    dryWet: {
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

  chorus: {
    rate: {
      value: 0.01,
      deviceParameter: 'frequency.value',
      range: {
        min: 0,
        max: 5,
        displayValueUnit: 'Hz',
      },
    },
    feedback: {
      value: 0.5,
      deviceParameter: 'feedback.value',
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
        displayValueUnit: '%',
      },
    },
    depth: {
      value: 0.5,
      deviceParameter: 'depth',
      range: {
        min: 0,
        max: 5,
      },
    },
    dryWet: {
      value: 0.5,
      deviceParameter: 'wet.value',
      midiControlMapping: 13,
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
        displayValueUnit: '%',
      },
    },
  },

  delay: {
    feedback: {
      value: 0.5,
      deviceParameter: 'feedback.value',
      range: {
        min: 0,
        max: 0.95,
        displayValueMultiplier: 100,
        displayValueUnit: '%',
      },
    },
    dryWet: {
      value: 0.5,
      deviceParameter: 'wet.value',
      midiControlMapping: 13,
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
        displayValueUnit: '%',
      },
    },
    time: {
      value: '8n.',
      deviceParameter: 'delayTime.value',
      options: ['16n.', '16n', '8n.', '8n', '4n.', '4n', '2n.', '2n', '1n'],
      optionNames: ['1/16.', '1/16', '1/8.', '1/8', '1/4.', '1/4', '1/2.', '1/2', '1/1'],
    },
  },

  reverb: {
    preDelay: {
      value: 0,
      deviceParameter: 'preDelay',
      range: {
        min: 0,
        max: 0.2,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    decay: {
      value: 0.25,
      deviceParameter: 'decay',
      range: {
        min: 0.001,
        max: 1,
        displayValueMultiplier: 1000,
        displayValueUnit: 'ms',
      },
    },
    dryWet: {
      value: 0.5,
      deviceParameter: 'wet.value',
      midiControlMapping: 91,
      range: {
        min: 0,
        max: 1,
        displayValueMultiplier: 100,
        displayValueUnit: '%',
      },
    },
  },
};

export class JamFMAudioGraph extends AudioGraphBase {
  fmParams: JamFMParameters;

  readonly synth: JamFMToneFMSynthNode;
  readonly filter: JamFMToneFilterNode;
  readonly filterLfo: JamFMToneLFONode;
  readonly distortion: JamFMToneDistortionNode;
  readonly chorus: JamFMToneChorusNode;
  readonly delay: JamFMTonePingPongDelayNode;
  readonly reverb: JamFMToneReverbNode;

  constructor() {
    super(jamFmParameters);
    this.fmParams = jamFmParameters;

    this.synth = new Tone.FMSynth({
      harmonicity: this.fmParams.synth.harmonicity.value,
      modulationIndex: this.fmParams.synth['mod-amount'].value,
      modulationEnvelope: {
        attack: this.fmParams.modEnv.attack.value,
        decay: this.fmParams.modEnv.decay.value,
        sustain: this.fmParams.modEnv.sustain.value,
        release: this.fmParams.modEnv.release.value,
      },
      envelope: {
        attack: this.fmParams.adsr.attack.value,
        decay: this.fmParams.adsr.decay.value,
        sustain: this.fmParams.adsr.sustain.value,
        release: this.fmParams.adsr.release.value,
      },
    });
    this.devices.instruments.synth = this.synth as unknown as AudioDeviceLike;

    this.filter = new Tone.Filter({
      frequency: this.fmParams.filter.cutoff.value,
      Q: this.fmParams.filter.resonance.value,
      type: this.fmParams.filter.type.value,
      rolloff: Number(this.fmParams.filter.rolloff.value),
    });
    this.devices.modules.filter = this.filter as unknown as AudioDeviceLike;

    this.filterLfo = new Tone.LFO(
      this.fmParams.filterLfo.rate.value,
      this.fmParams.filter.cutoff.range.min,
      this.fmParams.filter.cutoff.range.max,
    );
    this.filterLfo.amplitude.value = this.fmParams.filterLfo.amount.value;
    this.filterLfo.connect(this.filter.frequency);
    this.filterLfo.start();
    this.devices.modules.filterLfo = this.filterLfo as unknown as AudioDeviceLike;

    this.distortion = new Tone.Distortion({
      distortion: this.fmParams.distortion.distortion.value,
      wet: this.fmParams.distortion.dryWet.value,
    });
    this.devices.effects.distortion = this.distortion as unknown as AudioDeviceLike;

    this.chorus = new Tone.Chorus({
      frequency: this.fmParams.chorus.rate.value,
      depth: this.fmParams.chorus.depth.value,
      feedback: this.fmParams.chorus.feedback.value,
      wet: this.fmParams.chorus.dryWet.value,
    });
    this.chorus.start();
    this.devices.effects.chorus = this.chorus as unknown as AudioDeviceLike;

    this.delay = new Tone.PingPongDelay({
      delayTime: this.fmParams.delay.time.value,
      feedback: this.fmParams.delay.feedback.value,
      wet: this.fmParams.delay.dryWet.value,
    });
    this.devices.effects.delay = this.delay as unknown as AudioDeviceLike;

    this.reverb = new Tone.Reverb({
      preDelay: this.fmParams.reverb.preDelay.value,
      decay: this.fmParams.reverb.decay.value,
      wet: this.fmParams.reverb.dryWet.value,
    });
    this.devices.effects.reverb = this.reverb as unknown as AudioDeviceLike;

    this.synth.chain(
      this.filter,
      this.distortion,
      this.chorus,
      this.delay,
      this.reverb,
      this.groupBus,
    );

    this.devices.modules.adsr = this.synth.envelope as unknown as AudioDeviceLike;
    this.devices.modules.modEnv = this.synth.modulationEnvelope as unknown as AudioDeviceLike;
  }

  override updateDeviceParameterValue(
    deviceName: string,
    parameterName: string,
    parameterValue: unknown,
  ): void {
    // Tone.Filter.rolloff expects numeric dB/oct (-12 | -24), while Switch values are strings.
    if (deviceName === 'filter' && parameterName === 'rolloff') {
      const numeric = Number(parameterValue);
      const rolloff = numeric === -24 ? -24 : -12;
      AudioGraphBase.updateDeviceParameter(
        this.getDeviceByName(deviceName),
        this.params[deviceName][parameterName].deviceParameter,
        rolloff,
      );
      this.params[deviceName][parameterName].value = String(rolloff);
      return;
    }
    super.updateDeviceParameterValue(deviceName, parameterName, parameterValue);
  }

  playNote(
    note: string | number,
    velocity: number,
    slide: boolean,
    duration: string | number,
    time: number,
  ): void {
    this.synth.portamento = slide ? 0.08 : 0;
    this.synth.triggerAttackRelease(note, duration, time, velocity);
  }

  startNote(note: string | number, velocity: number, time: number, slide = false): void {
    this.synth.portamento = slide ? 0.08 : 0;
    this.synth.triggerAttack(note, time, velocity);
  }

  stopNote(time: number): void {
    this.synth.triggerRelease(time);
  }
}
