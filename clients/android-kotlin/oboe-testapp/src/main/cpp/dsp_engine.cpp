#include "dsp_engine.h"

#include <algorithm>
#include <cmath>

namespace jamconnect::oboe_testapp {

namespace {
constexpr float kTwoPi = 6.28318530717958647692f;
constexpr float kPi = 3.14159265358979323846f;
constexpr float kStepBeats = 0.25f; // 16th notes
constexpr double kSnapJumpBeats = 0.25;

inline float clampf(float v, float lo, float hi) {
    return std::max(lo, std::min(hi, v));
}

inline double clampd(double v, double lo, double hi) {
    return std::max(lo, std::min(hi, v));
}
} // namespace

DspEngine::DspEngine() = default;

void DspEngine::setSampleRate(float sampleRate) {
    if (std::isfinite(sampleRate) && sampleRate >= 8000.0f && sampleRate <= 192000.0f) {
        sampleRate_.store(sampleRate, std::memory_order_relaxed);
    }
}

void DspEngine::setTransport(bool isPlaying, double bpm, double beat) {
    const double safeBpm = std::isfinite(bpm) ? clampd(bpm, kMinBpm, kMaxBpm) : 120.0;
    const double safeBeat = (std::isfinite(beat) && beat >= 0.0) ? beat : 0.0;
    bpm_.store(safeBpm, std::memory_order_relaxed);
    targetBeat_.store(safeBeat, std::memory_order_relaxed);
    isPlaying_.store(isPlaying, std::memory_order_relaxed);
    transportGeneration_.fetch_add(1, std::memory_order_release);
}

void DspEngine::setParams(
    float cutoffHz,
    float resonance,
    float decayMs,
    int32_t waveform,
    float masterGain,
    bool metronomeEnabled,
    bool patternEnabled) {
    if (std::isfinite(cutoffHz)) {
        cutoffHz_.store(clampf(cutoffHz, kMinCutoffHz, kMaxCutoffHz), std::memory_order_relaxed);
    }
    if (std::isfinite(resonance)) {
        resonance_.store(clampf(resonance, kMinResonance, kMaxResonance), std::memory_order_relaxed);
    }
    if (std::isfinite(decayMs)) {
        decayMs_.store(clampf(decayMs, kMinDecayMs, kMaxDecayMs), std::memory_order_relaxed);
    }
    const int32_t safeWave = (waveform == static_cast<int32_t>(Waveform::Square))
        ? static_cast<int32_t>(Waveform::Square)
        : static_cast<int32_t>(Waveform::Saw);
    waveform_.store(safeWave, std::memory_order_relaxed);
    if (std::isfinite(masterGain)) {
        masterGain_.store(clampf(masterGain, 0.0f, 1.0f), std::memory_order_relaxed);
    }
    metronomeEnabled_.store(metronomeEnabled, std::memory_order_relaxed);
    patternEnabled_.store(patternEnabled, std::memory_order_relaxed);
}

void DspEngine::setStepMask(uint16_t mask) {
    stepMask_.store(mask, std::memory_order_relaxed);
}

bool DspEngine::pushNote(uint8_t midiNote, uint8_t velocity) {
    const size_t writeIdx = noteWriteIdx_.load(std::memory_order_relaxed);
    const size_t nextIdx = (writeIdx + 1) & (kNoteQueueCapacity - 1);
    const size_t readIdx = noteReadIdx_.load(std::memory_order_acquire);
    if (nextIdx == readIdx) {
        return false; // Queue full; drop safely with zero allocation.
    }
    noteQueue_[writeIdx] = NoteEvent{midiNote, velocity};
    noteWriteIdx_.store(nextIdx, std::memory_order_release);
    return true;
}

bool DspEngine::popNote(NoteEvent& outEvent) {
    const size_t readIdx = noteReadIdx_.load(std::memory_order_relaxed);
    const size_t writeIdx = noteWriteIdx_.load(std::memory_order_acquire);
    if (readIdx == writeIdx) {
        return false;
    }
    outEvent = noteQueue_[readIdx];
    noteReadIdx_.store((readIdx + 1) & (kNoteQueueCapacity - 1), std::memory_order_release);
    return true;
}

DspTelemetry DspEngine::getTelemetry() const {
    return DspTelemetry{
        activeStep_.load(std::memory_order_relaxed),
        peakLevel_.load(std::memory_order_relaxed),
        callbackCount_.load(std::memory_order_relaxed),
    };
}

float DspEngine::midiNoteToFreq(uint8_t midiNote) {
    return 440.0f * std::pow(2.0f, (static_cast<float>(midiNote) - 69.0f) / 12.0f);
}

void DspEngine::triggerAcidVoice(uint8_t midiNote, float velocityNorm) {
    acidFreq_ = midiNoteToFreq(midiNote);
    acidVelocity_ = clampf(velocityNorm, 0.1f, 1.0f);
    acidAmpEnv_ = 1.0f;
    acidFilterEnv_ = 1.0f;
}

void DspEngine::triggerMetronomeVoice(bool accentDownbeat) {
    if (accentDownbeat) {
        kickPhase_ = 0.0f;
        kickAmpEnv_ = 1.0f;
        kickPitchEnv_ = 1.0f;
    } else {
        tickPhase_ = 0.0f;
        tickAmpEnv_ = 0.75f;
    }
}

void DspEngine::advanceStep(int32_t stepIndex) {
    const int32_t wrapped = ((stepIndex % 16) + 16) % 16;
    activeStep_.store(wrapped, std::memory_order_relaxed);

    if (metronomeEnabled_.load(std::memory_order_relaxed)) {
        if (wrapped == 0) {
            triggerMetronomeVoice(true);
        } else if ((wrapped % 4) == 0) {
            triggerMetronomeVoice(false);
        }
    }

    if (patternEnabled_.load(std::memory_order_relaxed)) {
        const uint16_t mask = stepMask_.load(std::memory_order_relaxed);
        if ((mask & (1u << wrapped)) != 0u) {
            const uint8_t note = kPatternNotes[static_cast<size_t>(wrapped)];
            const float vel = ((wrapped % 4) == 0) ? 0.95f : 0.70f;
            triggerAcidVoice(note, vel);
        }
    }
}

void DspEngine::render(float* output, int32_t numFrames, int32_t numChannels) {
    if (output == nullptr || numFrames <= 0 || numChannels <= 0) {
        return;
    }

    callbackCount_.fetch_add(1, std::memory_order_relaxed);

    const float sr = sampleRate_.load(std::memory_order_relaxed);
    const float invSr = 1.0f / std::max(sr, 1.0f);
    const float cutoffBase = cutoffHz_.load(std::memory_order_relaxed);
    const float resonance = resonance_.load(std::memory_order_relaxed);
    const float decaySec = decayMs_.load(std::memory_order_relaxed) * 0.001f;
    const auto wave = static_cast<Waveform>(waveform_.load(std::memory_order_relaxed));
    const float gain = masterGain_.load(std::memory_order_relaxed);

    const bool playing = isPlaying_.load(std::memory_order_relaxed);
    const double bpm = bpm_.load(std::memory_order_relaxed);
    const uint64_t gen = transportGeneration_.load(std::memory_order_acquire);

    if (gen != lastTransportGen_) {
        lastTransportGen_ = gen;
        const double targetBeat = targetBeat_.load(std::memory_order_relaxed);
        if (playing) {
            if (!audioWasPlaying_ || std::fabs(targetBeat - currentBeat_) > kSnapJumpBeats) {
                currentBeat_ = targetBeat;
                lastTriggeredStep_ = -1;
            }
        } else {
            currentBeat_ = targetBeat;
            lastTriggeredStep_ = -1;
        }
    }
    audioWasPlaying_ = playing;

    if (!playing) {
        activeStep_.store(-1, std::memory_order_relaxed);
    }

    // Drain any queued live MIDI note triggers (never blocks, zero allocations).
    NoteEvent ev{};
    while (popNote(ev)) {
        if (ev.velocity > 0) {
            triggerAcidVoice(ev.midiNote, static_cast<float>(ev.velocity) / 127.0f);
        }
    }

    const double beatsPerSample = (bpm / 60.0) * static_cast<double>(invSr);
    const float ampDecayCoeff = std::exp(-invSr / std::max(decaySec, 0.02f));
    const float filtDecayCoeff = std::exp(-invSr / std::max(decaySec * 0.65f, 0.015f));
    const float kickAmpDecay = std::exp(-invSr / 0.16f);
    const float kickPitchDecay = std::exp(-invSr / 0.032f);
    const float tickAmpDecay = std::exp(-invSr / 0.028f);
    const float qDamp = clampf(1.0f - resonance * 0.92f, 0.08f, 1.0f);

    float blockPeak = 0.0f;

    for (int32_t frame = 0; frame < numFrames; ++frame) {
        if (playing) {
            const auto absoluteStep = static_cast<int32_t>(std::floor(currentBeat_ / kStepBeats));
            if (absoluteStep != lastTriggeredStep_) {
                lastTriggeredStep_ = absoluteStep;
                advanceStep(absoluteStep);
            }
            currentBeat_ += beatsPerSample;
        }

        // --- 303-style acid oscillator + resonant 2-pole SVF ---
        float acidSample = 0.0f;
        if (acidAmpEnv_ > 1e-4f) {
            float rawOsc = 0.0f;
            if (wave == Waveform::Square) {
                rawOsc = (acidPhase_ < 0.5f) ? 1.0f : -1.0f;
            } else {
                rawOsc = 2.0f * acidPhase_ - 1.0f;
            }
            acidPhase_ += acidFreq_ * invSr;
            if (acidPhase_ >= 1.0f) {
                acidPhase_ -= std::floor(acidPhase_);
            }

            const float envCutoff = cutoffBase + acidFilterEnv_ * (2600.0f + cutoffBase * 0.8f);
            const float clampedCutoff = clampf(envCutoff, 60.0f, sr * 0.42f);
            const float f = clampf(2.0f * std::sin(kPi * clampedCutoff * invSr), 0.001f, 0.85f);

            const float high = rawOsc - svfLow_ - qDamp * svfBand_;
            svfBand_ += f * high;
            svfLow_ += f * svfBand_;

            // Soft saturation inside voice prevents runaway peaks.
            acidSample = std::tanh(svfLow_ * (1.2f + resonance * 1.4f)) * acidAmpEnv_ * acidVelocity_ * 0.68f;

            acidAmpEnv_ *= ampDecayCoeff;
            acidFilterEnv_ *= filtDecayCoeff;
        } else {
            acidAmpEnv_ = 0.0f;
            acidFilterEnv_ = 0.0f;
            svfLow_ *= 0.99f;
            svfBand_ *= 0.99f;
        }

        // --- 909-style sync kick (downbeat) ---
        float kickSample = 0.0f;
        if (kickAmpEnv_ > 1e-4f) {
            const float kickFreq = 48.0f + 135.0f * kickPitchEnv_;
            kickPhase_ += kTwoPi * kickFreq * invSr;
            if (kickPhase_ >= kTwoPi) {
                kickPhase_ -= kTwoPi;
            }
            kickSample = std::sin(kickPhase_) * kickAmpEnv_ * 0.72f;
            kickAmpEnv_ *= kickAmpDecay;
            kickPitchEnv_ *= kickPitchDecay;
        } else {
            kickAmpEnv_ = 0.0f;
        }

        // --- Sync beat click (beats 2, 3, 4) ---
        float tickSample = 0.0f;
        if (tickAmpEnv_ > 1e-4f) {
            tickPhase_ += kTwoPi * 1650.0f * invSr;
            if (tickPhase_ >= kTwoPi) {
                tickPhase_ -= kTwoPi;
            }
            tickSample = std::sin(tickPhase_) * tickAmpEnv_ * 0.35f;
            tickAmpEnv_ *= tickAmpDecay;
        } else {
            tickAmpEnv_ = 0.0f;
        }

        const float mixed = std::tanh((acidSample + kickSample + tickSample) * gain);
        const float absSample = std::fabs(mixed);
        if (absSample > blockPeak) {
            blockPeak = absSample;
        }

        const int32_t base = frame * numChannels;
        for (int32_t ch = 0; ch < numChannels; ++ch) {
            output[base + ch] = mixed;
        }
    }

    const float prevPeak = peakLevel_.load(std::memory_order_relaxed);
    const float nextPeak = std::max(blockPeak, prevPeak * 0.88f);
    peakLevel_.store(nextPeak, std::memory_order_relaxed);
}

} // namespace jamconnect::oboe_testapp
