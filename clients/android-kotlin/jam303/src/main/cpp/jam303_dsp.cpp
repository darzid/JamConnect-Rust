#include "jam303_dsp.h"

#include <algorithm>
#include <cmath>

namespace jamconnect::jam303 {

namespace {
constexpr float kPi = 3.14159265358979323846f;
constexpr float kTwoPi = 6.28318530717958647692f;
constexpr double kStepBeats = 0.25; // 16th note
constexpr double kSnapJumpBeats = 0.25;
constexpr uint32_t kScopeDecimation = 3;

inline float clampf(float v, float lo, float hi) {
    return std::max(lo, std::min(hi, v));
}

inline double clampd(double v, double lo, double hi) {
    return std::max(lo, std::min(hi, v));
}

inline float dbToLin(float db) {
    return std::pow(10.0f, db * 0.05f);
}

inline float linToDb(float lin) {
    return 20.0f * std::log10(std::max(lin, 1e-6f));
}
} // namespace

Jam303Dsp::Jam303Dsp()
    : delayBufL_(kMaxDelaySamples, 0.0f),
      delayBufR_(kMaxDelaySamples, 0.0f) {
    // Initialize with default Phuture Acid pattern so the app sounds great immediately.
    static constexpr uint32_t kDefaultSteps[16] = {
        packStep(0, 2, true, true, false),   // C2 A
        packStep(0, 3, true, false, true),   // C3 S
        packStep(0, 2, true, false, false),  // C2
        packStep(3, 2, true, true, false),   // D#2 A
        packStep(0, 2, false, false, false), // rest
        packStep(5, 2, true, false, true),   // F2 S
        packStep(7, 2, true, true, false),   // G2 A
        packStep(10, 2, true, false, false), // A#2
        packStep(0, 3, true, true, true),    // C3 A S
        packStep(0, 2, true, false, false),  // C2
        packStep(3, 3, true, true, false),   // D#3 A
        packStep(0, 2, false, false, false), // rest
        packStep(5, 2, true, false, true),   // F2 S
        packStep(7, 2, true, true, false),   // G2 A
        packStep(10, 2, true, false, false), // A#2
        packStep(8, 2, true, true, false),   // G#2 A
    };
    setAllSteps(kDefaultSteps, 16);
    for (auto& s : scopeBuf_) {
        s.store(0.0f, std::memory_order_relaxed);
    }
}

void Jam303Dsp::setSampleRate(float sampleRate) {
    if (std::isfinite(sampleRate) && sampleRate >= 8000.0f && sampleRate <= 192000.0f) {
        sampleRate_.store(sampleRate, std::memory_order_relaxed);
    }
}

void Jam303Dsp::setTransport(bool isPlaying, double bpm, double beat) {
    const double safeBpm = std::isfinite(bpm) ? clampd(bpm, 60.0, 200.0) : 124.0;
    const double safeBeat = (std::isfinite(beat) && beat >= 0.0) ? beat : 0.0;
    bpm_.store(safeBpm, std::memory_order_relaxed);
    targetBeat_.store(safeBeat, std::memory_order_relaxed);
    isPlaying_.store(isPlaying, std::memory_order_relaxed);
    transportGen_.fetch_add(1, std::memory_order_release);
}

void Jam303Dsp::setSynthParams(
    float tuneCents,
    float cutoffHz,
    float resonanceQ,
    float envMod,
    float decaySec,
    float accent,
    int32_t waveform,
    float masterLevel,
    float swingPct) {
    if (std::isfinite(tuneCents)) tuneCents_.store(clampf(tuneCents, -1200.0f, 1200.0f), std::memory_order_relaxed);
    if (std::isfinite(cutoffHz)) cutoffHz_.store(clampf(cutoffHz, 100.0f, 8000.0f), std::memory_order_relaxed);
    if (std::isfinite(resonanceQ)) resonanceQ_.store(clampf(resonanceQ, 1.0f, 20.0f), std::memory_order_relaxed);
    if (std::isfinite(envMod)) envMod_.store(clampf(envMod, 0.0f, 1.0f), std::memory_order_relaxed);
    if (std::isfinite(decaySec)) decaySec_.store(clampf(decaySec, 0.1f, 1.2f), std::memory_order_relaxed);
    if (std::isfinite(accent)) accent_.store(clampf(accent, 0.0f, 1.0f), std::memory_order_relaxed);
    waveform_.store(waveform == static_cast<int32_t>(Waveform::Square) ? 1 : 0, std::memory_order_relaxed);
    if (std::isfinite(masterLevel)) masterLevel_.store(clampf(masterLevel, 0.0f, 1.0f), std::memory_order_relaxed);
    if (std::isfinite(swingPct)) swingPct_.store(clampf(swingPct, 0.0f, 50.0f), std::memory_order_relaxed);
}

void Jam303Dsp::setModParams(
    float cutoffLfoAmount,
    float cutoffLfoPhaseDeg,
    float cutoffLfoRateBeats,
    float resLfoAmount,
    float resLfoPhaseDeg,
    float resLfoRateBeats) {
    if (std::isfinite(cutoffLfoAmount)) cutoffLfoAmount_.store(clampf(cutoffLfoAmount, 0.0f, 1.0f), std::memory_order_relaxed);
    if (std::isfinite(cutoffLfoPhaseDeg)) cutoffLfoPhaseDeg_.store(clampf(cutoffLfoPhaseDeg, 0.0f, 360.0f), std::memory_order_relaxed);
    if (std::isfinite(cutoffLfoRateBeats)) cutoffLfoRateBeats_.store(clampf(cutoffLfoRateBeats, 0.05f, 1024.0f), std::memory_order_relaxed);
    if (std::isfinite(resLfoAmount)) resLfoAmount_.store(clampf(resLfoAmount, 0.0f, 1.0f), std::memory_order_relaxed);
    if (std::isfinite(resLfoPhaseDeg)) resLfoPhaseDeg_.store(clampf(resLfoPhaseDeg, 0.0f, 360.0f), std::memory_order_relaxed);
    if (std::isfinite(resLfoRateBeats)) resLfoRateBeats_.store(clampf(resLfoRateBeats, 0.05f, 1024.0f), std::memory_order_relaxed);
}

void Jam303Dsp::setFxParams(
    float delayBeats,
    float delayFeedback,
    float delayAmount,
    int32_t distOversample,
    float distDrive,
    float distDryWet,
    float compThresholdDb,
    float compKneeDb,
    float compRatio,
    float compAttackSec,
    float compReleaseSec,
    float limThresholdDb,
    float limMakeup) {
    if (std::isfinite(delayBeats)) delayBeats_.store(clampf(delayBeats, 0.05f, 16.0f), std::memory_order_relaxed);
    if (std::isfinite(delayFeedback)) delayFeedback_.store(clampf(delayFeedback, 0.0f, 0.95f), std::memory_order_relaxed);
    if (std::isfinite(delayAmount)) delayAmount_.store(clampf(delayAmount, 0.0f, 1.0f), std::memory_order_relaxed);
    const int32_t safeOs = (distOversample == 4) ? 4 : ((distOversample == 2) ? 2 : 1);
    distOversample_.store(safeOs, std::memory_order_relaxed);
    if (std::isfinite(distDrive)) distDrive_.store(clampf(distDrive, 0.0f, 1.0f), std::memory_order_relaxed);
    if (std::isfinite(distDryWet)) distDryWet_.store(clampf(distDryWet, 0.0f, 1.0f), std::memory_order_relaxed);
    if (std::isfinite(compThresholdDb)) compThresholdDb_.store(clampf(compThresholdDb, -90.0f, 0.0f), std::memory_order_relaxed);
    if (std::isfinite(compKneeDb)) compKneeDb_.store(clampf(compKneeDb, 0.0f, 40.0f), std::memory_order_relaxed);
    if (std::isfinite(compRatio)) compRatio_.store(clampf(compRatio, 1.0f, 20.0f), std::memory_order_relaxed);
    if (std::isfinite(compAttackSec)) compAttackSec_.store(clampf(compAttackSec, 0.001f, 1.0f), std::memory_order_relaxed);
    if (std::isfinite(compReleaseSec)) compReleaseSec_.store(clampf(compReleaseSec, 0.01f, 1.0f), std::memory_order_relaxed);
    if (std::isfinite(limThresholdDb)) limThresholdDb_.store(clampf(limThresholdDb, -30.0f, 0.0f), std::memory_order_relaxed);
    if (std::isfinite(limMakeup)) limMakeup_.store(clampf(limMakeup, 1.0f, 10.0f), std::memory_order_relaxed);
}

void Jam303Dsp::setStep(int32_t index, uint32_t packed) {
    if (index >= 0 && static_cast<size_t>(index) < kNumSteps) {
        steps_[static_cast<size_t>(index)].store(packed, std::memory_order_relaxed);
    }
}

void Jam303Dsp::setAllSteps(const uint32_t* packedSteps, size_t count) {
    if (packedSteps == nullptr) return;
    const size_t n = std::min(count, kNumSteps);
    for (size_t i = 0; i < n; ++i) {
        steps_[i].store(packedSteps[i], std::memory_order_relaxed);
    }
}

bool Jam303Dsp::pushNote(uint8_t midiNote, uint8_t velocity, bool isOn) {
    const size_t writeIdx = noteWriteIdx_.load(std::memory_order_relaxed);
    const size_t nextIdx = (writeIdx + 1u) & (kNoteQueueCapacity - 1u);
    const size_t readIdx = noteReadIdx_.load(std::memory_order_acquire);
    if (nextIdx == readIdx) {
        return false;
    }
    noteQueue_[writeIdx] = NoteEvent{midiNote, velocity, isOn};
    noteWriteIdx_.store(nextIdx, std::memory_order_release);
    return true;
}

bool Jam303Dsp::popNote(NoteEvent& outEvent) {
    const size_t readIdx = noteReadIdx_.load(std::memory_order_relaxed);
    const size_t writeIdx = noteWriteIdx_.load(std::memory_order_acquire);
    if (readIdx == writeIdx) {
        return false;
    }
    outEvent = noteQueue_[readIdx];
    noteReadIdx_.store((readIdx + 1u) & (kNoteQueueCapacity - 1u), std::memory_order_release);
    return true;
}

Jam303Telemetry Jam303Dsp::getTelemetry() const {
    return Jam303Telemetry{
        activeStep_.load(std::memory_order_relaxed),
        peakLevel_.load(std::memory_order_relaxed),
        compReductionDb_.load(std::memory_order_relaxed),
        limiterReductionDb_.load(std::memory_order_relaxed),
        callbackCount_.load(std::memory_order_relaxed),
    };
}

void Jam303Dsp::copyScope(float* out, int32_t count) const {
    if (out == nullptr || count <= 0) return;
    const size_t n = std::min(static_cast<size_t>(count), kScopeSize);
    const size_t writePos = scopeWriteIdx_.load(std::memory_order_relaxed);
    for (size_t i = 0; i < n; ++i) {
        const size_t idx = (writePos + kScopeSize - n + i) & (kScopeSize - 1u);
        out[i] = scopeBuf_[idx].load(std::memory_order_relaxed);
    }
}

float Jam303Dsp::midiNoteToFreq(float midiNote) {
    return 440.0f * std::pow(2.0f, (midiNote - 69.0f) / 12.0f);
}

Jam303Dsp::UnpackedStep Jam303Dsp::unpackStep(uint32_t packed) {
    return UnpackedStep{
        static_cast<uint8_t>(packed & 0x0Fu),
        static_cast<uint8_t>((packed >> 4) & 0x07u),
        (packed & (1u << 8)) != 0u,
        (packed & (1u << 9)) != 0u,
        (packed & (1u << 10)) != 0u,
    };
}

float Jam303Dsp::polyBlep(float t, float dt) {
    if (t < dt) {
        const float x = t / dt;
        return x + x - x * x - 1.0f;
    }
    if (t > 1.0f - dt) {
        const float x = (t - 1.0f) / dt;
        return x * x + x + x + 1.0f;
    }
    return 0.0f;
}

float Jam303Dsp::processLadderFilter(
    float input,
    float cutoffHz,
    float resonanceNorm,
    float invSr) {
    const float fc = clampf(cutoffHz, 40.0f, (1.0f / invSr) * 0.42f);
    const float f = clampf(1.0f - std::exp(-kTwoPi * fc * invSr), 0.001f, 0.72f);
    const float k = clampf(resonanceNorm * 3.85f, 0.0f, 3.85f);

    const float x = std::tanh(input - k * s4_);
    s1_ += f * (x - s1_);
    s2_ += f * (s1_ - s2_);
    s3_ += f * (s2_ - s3_);
    s4_ += f * (s3_ - s4_);

    // Flush denormals.
    if (std::fabs(s1_) < 1e-18f) s1_ = 0.0f;
    if (std::fabs(s2_) < 1e-18f) s2_ = 0.0f;
    if (std::fabs(s3_) < 1e-18f) s3_ = 0.0f;
    if (std::fabs(s4_) < 1e-18f) s4_ = 0.0f;

    return s4_;
}

float Jam303Dsp::processModFilter(float input, float cutoffHz, float invSr) {
    const float fc = clampf(cutoffHz, 60.0f, (1.0f / invSr) * 0.44f);
    const float f = clampf(2.0f * std::sin(kPi * fc * invSr), 0.001f, 0.85f);
    const float high = input - modLow_ - 0.707f * modBand_;
    modBand_ += f * high;
    modLow_ += f * modBand_;
    if (std::fabs(modLow_) < 1e-18f) modLow_ = 0.0f;
    if (std::fabs(modBand_) < 1e-18f) modBand_ = 0.0f;
    return modLow_;
}

float Jam303Dsp::processDistortion(float input, float drive, int32_t oversample, float dryWet) {
    if (dryWet <= 1e-4f || drive <= 1e-4f) {
        distPrevSample_ = input;
        return input;
    }
    const float gain = 1.0f + drive * 18.0f;
    const float norm = 1.0f / std::max(std::tanh(gain * 0.65f), 0.25f);
    const int os = (oversample == 4) ? 4 : ((oversample == 2) ? 2 : 1);

    float wet = 0.0f;
    for (int i = 1; i <= os; ++i) {
        const float alpha = static_cast<float>(i) / static_cast<float>(os);
        const float s = distPrevSample_ + (input - distPrevSample_) * alpha;
        wet += std::tanh(s * gain) * norm;
    }
    wet /= static_cast<float>(os);
    distPrevSample_ = input;
    return input * (1.0f - dryWet) + wet * dryWet;
}

void Jam303Dsp::triggerVoice(
    float targetMidi,
    bool accent,
    bool slide,
    bool fromSequencer,
    float envVel) {
    targetMidi_ = clampf(targetMidi, 12.0f, 108.0f);
    slideActive_ = slide;
    if (!slide) {
        currentMidi_ = targetMidi_;
    }
    voiceAccent_ = accent;
    voiceFromSequencer_ = fromSequencer;
    voiceVelocity_ = clampf(envVel, 0.1f, 1.0f);
    voiceHeld_ = true;
    // Slide reuses existing envelopes for authentic TB-303 tied glide.
    if (!slide || ampEnv_ < 0.08f) {
        ampEnv_ = 1.0f;
        filterEnv_ = 1.0f;
    } else {
        ampEnv_ = std::max(ampEnv_, 0.85f);
        filterEnv_ = std::max(filterEnv_, 0.70f);
    }
}

void Jam303Dsp::releaseVoice() {
    voiceHeld_ = false;
    heldNote_ = -1;
}

double Jam303Dsp::beatForAbsoluteStep(int32_t absoluteStep, double swingPct) const {
    const double baseBeat = static_cast<double>(absoluteStep) * kStepBeats;
    if ((absoluteStep & 1) != 0) {
        // Odd 16th steps delayed up to +50% of a 16th note (swing 0..50%).
        return baseBeat + (swingPct * 0.01) * kStepBeats;
    }
    return baseBeat;
}

void Jam303Dsp::triggerStep(int32_t stepIndex, double stepDurationSec) {
    const int32_t wrapped = ((stepIndex % 16) + 16) % 16;
    activeStep_.store(wrapped, std::memory_order_relaxed);
    const UnpackedStep st = unpackStep(steps_[static_cast<size_t>(wrapped)].load(std::memory_order_relaxed));
    if (!st.gate) {
        return;
    }
    const float midi = static_cast<float>((static_cast<int32_t>(st.octave) + 1) * 12 + static_cast<int32_t>(st.noteIdx));
    triggerVoice(midi, st.accent, st.slide, true, st.accent ? 1.0f : 0.78f);
    noteRemainingSec_ = st.slide ? (stepDurationSec * 1.15) : (stepDurationSec * 0.65);
}

void Jam303Dsp::render(float* output, int32_t numFrames, int32_t numChannels) {
    if (output == nullptr || numFrames <= 0 || numChannels <= 0) {
        return;
    }
    callbackCount_.fetch_add(1, std::memory_order_relaxed);

    const float sr = sampleRate_.load(std::memory_order_relaxed);
    const float invSr = 1.0f / std::max(sr, 1.0f);
    const bool playing = isPlaying_.load(std::memory_order_relaxed);
    const double bpm = bpm_.load(std::memory_order_relaxed);
    const uint64_t gen = transportGen_.load(std::memory_order_acquire);

    if (gen != lastTransportGen_) {
        lastTransportGen_ = gen;
        const double targetBeat = targetBeat_.load(std::memory_order_relaxed);
        if (playing) {
            if (!audioWasPlaying_ || std::fabs(targetBeat - currentBeat_) > kSnapJumpBeats) {
                currentBeat_ = targetBeat;
                lastTriggeredStep_ = static_cast<int32_t>(std::floor(targetBeat / kStepBeats)) - 1;
            }
        } else {
            currentBeat_ = targetBeat;
            lastTriggeredStep_ = -1;
            if (voiceFromSequencer_) {
                releaseVoice();
            }
        }
    }
    audioWasPlaying_ = playing;
    if (!playing) {
        activeStep_.store(-1, std::memory_order_relaxed);
    }

    // Drain live MIDI queue.
    NoteEvent ev{};
    while (popNote(ev)) {
        if (ev.isOn && ev.velocity > 0) {
            heldNote_ = ev.midiNote;
            triggerVoice(
                static_cast<float>(ev.midiNote),
                ev.velocity > 100,
                false,
                false,
                static_cast<float>(ev.velocity) / 127.0f);
        } else if (heldNote_ == ev.midiNote || !ev.isOn) {
            releaseVoice();
        }
    }

    // Snapshot params once per audio buffer.
    const float tuneSemis = tuneCents_.load(std::memory_order_relaxed) / 100.0f;
    const float cutoffBase = cutoffHz_.load(std::memory_order_relaxed);
    const float resQ = resonanceQ_.load(std::memory_order_relaxed);
    const float envMod = envMod_.load(std::memory_order_relaxed);
    const float decaySec = decaySec_.load(std::memory_order_relaxed);
    const float accentAmt = accent_.load(std::memory_order_relaxed);
    const auto wave = static_cast<Waveform>(waveform_.load(std::memory_order_relaxed));
    const float masterLevel = masterLevel_.load(std::memory_order_relaxed);
    const double swingPct = static_cast<double>(swingPct_.load(std::memory_order_relaxed));

    const float cLfoAmt = cutoffLfoAmount_.load(std::memory_order_relaxed);
    const float cLfoPhaseRad = cutoffLfoPhaseDeg_.load(std::memory_order_relaxed) * (kPi / 180.0f);
    const float cLfoRate = std::max(cutoffLfoRateBeats_.load(std::memory_order_relaxed), 0.05f);
    const float rLfoAmt = resLfoAmount_.load(std::memory_order_relaxed);
    const float rLfoPhaseRad = resLfoPhaseDeg_.load(std::memory_order_relaxed) * (kPi / 180.0f);
    const float rLfoRate = std::max(resLfoRateBeats_.load(std::memory_order_relaxed), 0.05f);

    const float delayBeats = delayBeats_.load(std::memory_order_relaxed);
    const float delayFb = delayFeedback_.load(std::memory_order_relaxed);
    const float delayAmt = delayAmount_.load(std::memory_order_relaxed);
    const int32_t distOs = distOversample_.load(std::memory_order_relaxed);
    const float distDrive = distDrive_.load(std::memory_order_relaxed);
    const float distDryWet = distDryWet_.load(std::memory_order_relaxed);

    const float compThresh = compThresholdDb_.load(std::memory_order_relaxed);
    const float compKnee = compKneeDb_.load(std::memory_order_relaxed);
    const float compRatio = std::max(compRatio_.load(std::memory_order_relaxed), 1.0f);
    const float compAtkCoeff = std::exp(-invSr / std::max(compAttackSec_.load(std::memory_order_relaxed), 0.001f));
    const float compRelCoeff = std::exp(-invSr / std::max(compReleaseSec_.load(std::memory_order_relaxed), 0.01f));
    const float limThresh = limThresholdDb_.load(std::memory_order_relaxed);
    const float limMakeup = limMakeup_.load(std::memory_order_relaxed);

    const double beatsPerSec = bpm / 60.0;
    const double beatsPerSample = beatsPerSec * static_cast<double>(invSr);
    const double stepDurationSec = kStepBeats / std::max(beatsPerSec, 0.01);

    const float targetDelaySamples = clampf(
        static_cast<float>((delayBeats / beatsPerSec) * sr),
        16.0f,
        static_cast<float>(kMaxDelaySamples - 2u));

    const float glideCoeff = 1.0f - std::exp(-invSr / 0.022f); // ~80ms full slide
    const float releaseDecayCoeff = std::exp(-invSr / 0.05f);
    const float accentDecaySec = std::max(decaySec * 0.7f, 0.06f);
    const float normalDecaySec = std::max(decaySec, 0.08f);

    float blockPeak = 0.0f;
    float maxCompGr = 0.0f;
    float maxLimGr = 0.0f;

    for (int32_t frame = 0; frame < numFrames; ++frame) {
        if (playing) {
            const int32_t candidateStep = lastTriggeredStep_ + 1;
            if (currentBeat_ >= beatForAbsoluteStep(candidateStep, swingPct)) {
                lastTriggeredStep_ = candidateStep;
                triggerStep(candidateStep, stepDurationSec);
            }
            if (voiceFromSequencer_ && voiceHeld_) {
                noteRemainingSec_ -= static_cast<double>(invSr);
                if (noteRemainingSec_ <= 0.0) {
                    voiceHeld_ = false;
                }
            }
            currentBeat_ += beatsPerSample;
        }

        // Smooth portamento glide.
        if (slideActive_) {
            currentMidi_ += (targetMidi_ - currentMidi_) * glideCoeff;
        } else {
            currentMidi_ = targetMidi_;
        }

        // LFO modulation (beat-synced).
        const float cLfoSin = 0.5f + 0.5f * std::sin(kTwoPi * static_cast<float>(currentBeat_ / cLfoRate) + cLfoPhaseRad);
        const float rLfoSin = 0.5f + 0.5f * std::sin(kTwoPi * static_cast<float>(currentBeat_ / rLfoRate) + rLfoPhaseRad);

        // --- TB-303 Oscillator + 4-pole Ladder Filter ---
        float voiceSample = 0.0f;
        if (ampEnv_ > 1e-4f) {
            const float freq = midiNoteToFreq(currentMidi_ + tuneSemis);
            const float dt = clampf(freq * invSr, 0.00001f, 0.48f);

            float osc = 0.0f;
            if (wave == Waveform::Square) {
                osc = (oscPhase_ < 0.5f) ? 1.0f : -1.0f;
                osc += polyBlep(oscPhase_, dt);
                float t2 = oscPhase_ + 0.5f;
                if (t2 >= 1.0f) t2 -= 1.0f;
                osc -= polyBlep(t2, dt);
            } else {
                osc = 2.0f * oscPhase_ - 1.0f;
                osc -= polyBlep(oscPhase_, dt);
            }

            oscPhase_ += dt;
            if (oscPhase_ >= 1.0f) {
                oscPhase_ -= std::floor(oscPhase_);
            }

            // Squared filter envelope contour + accent boost matching jam303-audiograph.ts.
            const float envShape = filterEnv_ * filterEnv_;
            const float octaves = voiceAccent_ ? (envMod * 7.5f * accentAmt) : (envMod * 4.5f);
            const float envCutoff = cutoffBase * std::pow(2.0f, envShape * octaves);

            const float effectiveQ = (rLfoAmt > 0.001f)
                ? (resQ * (1.0f - rLfoAmt) + (1.0f + rLfoSin * 19.0f) * rLfoAmt)
                : resQ;
            const float resNorm = clampf((effectiveQ - 1.0f) / 19.0f, 0.0f, 1.0f);

            const float filtered = processLadderFilter(osc * 0.65f, envCutoff, resNorm, invSr);
            const float accentGainDb = voiceAccent_ ? (-4.0f + 4.0f * accentAmt) : -8.0f;
            voiceSample = filtered * ampEnv_ * voiceVelocity_ * dbToLin(accentGainDb) * 1.9f;

            const float activeDecay = voiceAccent_ ? accentDecaySec : normalDecaySec;
            const float ampDecayCoeff = voiceHeld_
                ? std::exp(-invSr / std::max(activeDecay * 1.4f, 0.1f))
                : releaseDecayCoeff;
            const float filtDecayCoeff = std::exp(-invSr / activeDecay);
            ampEnv_ *= ampDecayCoeff;
            filterEnv_ *= filtDecayCoeff;
        } else {
            ampEnv_ = 0.0f;
            filterEnv_ = 0.0f;
            s1_ *= 0.99f;
            s2_ *= 0.99f;
            s3_ *= 0.99f;
            s4_ *= 0.99f;
        }

        // --- Post-303 Modulated Filter (Cutoff LFO) ---
        float mono = voiceSample;
        if (cLfoAmt > 0.001f) {
            const float modCutoff = 100.0f + cLfoSin * 7900.0f;
            const float modOut = processModFilter(mono, modCutoff, invSr);
            mono = mono * (1.0f - cLfoAmt) + modOut * cLfoAmt;
        }

        // --- Oversampled Waveshaper Distortion ---
        mono = processDistortion(mono, distDrive, distOs, distDryWet);

        // --- Stereo Ping-Pong Delay ---
        smoothedDelaySamples_ += (targetDelaySamples - smoothedDelaySamples_) * 0.0005f;
        const auto dSamples = static_cast<size_t>(clampf(smoothedDelaySamples_, 16.0f, static_cast<float>(kMaxDelaySamples - 2u)));
        const size_t readIdx = (delayWriteIdx_ + kMaxDelaySamples - dSamples) % kMaxDelaySamples;
        const float tapL = delayBufL_[readIdx];
        const float tapR = delayBufR_[readIdx];

        delayBufL_[delayWriteIdx_] = mono + tapR * delayFb;
        delayBufR_[delayWriteIdx_] = tapL * delayFb;
        delayWriteIdx_ = (delayWriteIdx_ + 1u) % kMaxDelaySamples;

        float outL = mono + tapL * delayAmt;
        float outR = mono + tapR * delayAmt;

        // --- Soft-Knee Bus Compressor ---
        const float detLin = std::max(std::fabs(outL), std::fabs(outR));
        const float detDb = linToDb(detLin);
        if (detDb > compEnvDb_) {
            compEnvDb_ = compAtkCoeff * compEnvDb_ + (1.0f - compAtkCoeff) * detDb;
        } else {
            compEnvDb_ = compRelCoeff * compEnvDb_ + (1.0f - compRelCoeff) * detDb;
        }
        float compGrDb = 0.0f;
        if (compRatio > 1.001f) {
            const float over = compEnvDb_ - compThresh;
            if (compKnee > 0.01f && over > -compKnee * 0.5f && over < compKnee * 0.5f) {
                const float x = over + compKnee * 0.5f;
                compGrDb = ((1.0f / compRatio) - 1.0f) * (x * x) / (2.0f * compKnee);
            } else if (over >= compKnee * 0.5f) {
                compGrDb = ((1.0f / compRatio) - 1.0f) * over;
            }
            const float compGain = dbToLin(compGrDb);
            outL *= compGain;
            outR *= compGain;
            maxCompGr = std::max(maxCompGr, -compGrDb);
        }

        // --- Master Limiter + Soft Ceiling ---
        const float limThreshLin = dbToLin(limThresh);
        outL *= limMakeup * 0.5f;
        outR *= limMakeup * 0.5f;
        const float preLimPeak = std::max(std::fabs(outL), std::fabs(outR));
        const float desiredLimGain = (preLimPeak > limThreshLin) ? (limThreshLin / preLimPeak) : 1.0f;
        if (desiredLimGain < limEnv_) {
            limEnv_ = desiredLimGain; // fast attack
        } else {
            limEnv_ = 0.9992f * limEnv_ + 0.0008f * desiredLimGain;
        }
        const float limGrDb = -linToDb(limEnv_);
        maxLimGr = std::max(maxLimGr, std::max(0.0f, limGrDb));

        outL = std::tanh(outL * limEnv_ * masterLevel);
        outR = std::tanh(outR * limEnv_ * masterLevel);

        const float absPeak = std::max(std::fabs(outL), std::fabs(outR));
        if (absPeak > blockPeak) {
            blockPeak = absPeak;
        }

        // Decimated oscilloscope write.
        if ((scopeDecimCounter_++ % kScopeDecimation) == 0u) {
            const size_t sIdx = scopeWriteIdx_.load(std::memory_order_relaxed);
            scopeBuf_[sIdx].store(0.5f * (outL + outR), std::memory_order_relaxed);
            scopeWriteIdx_.store((sIdx + 1u) & (kScopeSize - 1u), std::memory_order_relaxed);
        }

        const int32_t base = frame * numChannels;
        if (numChannels == 1) {
            output[base] = 0.5f * (outL + outR);
        } else {
            output[base] = outL;
            output[base + 1] = outR;
            for (int32_t ch = 2; ch < numChannels; ++ch) {
                output[base + ch] = 0.5f * (outL + outR);
            }
        }
    }

    const float prevPeak = peakLevel_.load(std::memory_order_relaxed);
    peakLevel_.store(std::max(blockPeak, prevPeak * 0.88f), std::memory_order_relaxed);
    const float prevComp = compReductionDb_.load(std::memory_order_relaxed);
    compReductionDb_.store(std::max(maxCompGr, prevComp * 0.85f), std::memory_order_relaxed);
    const float prevLim = limiterReductionDb_.load(std::memory_order_relaxed);
    limiterReductionDb_.store(std::max(maxLimGr, prevLim * 0.85f), std::memory_order_relaxed);
}

} // namespace jamconnect::jam303
