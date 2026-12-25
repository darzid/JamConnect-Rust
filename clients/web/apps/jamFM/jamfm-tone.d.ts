/**
 * Tone.js type augmentations required by JamFM.
 * Prefixed with `JamFM` to avoid global interface collisions across migrated apps.
 */

interface JamFMToneParamNode {
  value: number | string;
}

interface JamFMToneEnvelopeNode {
  attack: number;
  decay: number;
  sustain: number;
  release: number;
}

interface JamFMToneChainableAudioNode extends ToneAudioNodeLike {
  chain(...nodes: unknown[]): this;
}

interface JamFMToneFMSynthNode extends JamFMToneChainableAudioNode {
  harmonicity: JamFMToneParamNode;
  modulationIndex: JamFMToneParamNode;
  envelope: JamFMToneEnvelopeNode;
  modulationEnvelope: JamFMToneEnvelopeNode;
  portamento: number;
  triggerAttackRelease(
    note: string | number,
    duration: string | number,
    time?: number | string,
    velocity?: number,
  ): void;
  triggerAttack(note: string | number, time?: number | string, velocity?: number): void;
  triggerRelease(time?: number | string): void;
}

interface JamFMToneFilterNode extends ToneAudioNodeLike {
  frequency: JamFMToneParamNode;
  Q: JamFMToneParamNode;
  type: string;
  rolloff: number;
}

interface JamFMToneLFONode extends ToneAudioNodeLike {
  frequency: JamFMToneParamNode;
  amplitude: JamFMToneParamNode;
  start(time?: number | string): this;
  stop(time?: number | string): this;
}

interface JamFMToneDistortionNode extends ToneAudioNodeLike {
  distortion: number;
  wet: JamFMToneParamNode;
}

interface JamFMToneChorusNode extends ToneAudioNodeLike {
  frequency: JamFMToneParamNode;
  feedback: JamFMToneParamNode;
  depth: number;
  wet: JamFMToneParamNode;
  start(time?: number | string): this;
}

interface JamFMTonePingPongDelayNode extends ToneAudioNodeLike {
  delayTime: JamFMToneParamNode;
  feedback: JamFMToneParamNode;
  wet: JamFMToneParamNode;
}

interface JamFMToneReverbNode extends ToneAudioNodeLike {
  preDelay: number;
  decay: number;
  wet: JamFMToneParamNode;
}

interface ToneGlobal {
  FMSynth: new (options?: Record<string, unknown>) => JamFMToneFMSynthNode;
  Filter: new (options?: Record<string, unknown>) => JamFMToneFilterNode;
  LFO: new (frequency?: string | number, min?: number, max?: number) => JamFMToneLFONode;
  Distortion: new (options?: { distortion?: number; wet?: number }) => JamFMToneDistortionNode;
  Chorus: new (options?: {
    frequency?: number | string;
    depth?: number;
    feedback?: number;
    wet?: number;
  }) => JamFMToneChorusNode;
  PingPongDelay: new (options?: {
    delayTime?: string | number;
    feedback?: number;
    wet?: number;
  }) => JamFMTonePingPongDelayNode;
  Reverb: new (options?: { preDelay?: number; decay?: number; wet?: number }) => JamFMToneReverbNode;
}
