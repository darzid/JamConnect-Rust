#pragma once

#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <vector>

namespace jamconnect::jam303 {

enum class Waveform : int32_t {
    Saw = 0,
    Square = 1,
};

struct NoteEvent {
    uint8_t midiNote = 0;
    uint8_t velocity = 0;
    bool isOn = false;
};

struct Jam303Telemetry {
    int32_t activeStep = -1;
    float peakLevel = 0.0f;
    float compReductionDb = 0.0f;
    float limiterReductionDb = 0.0f;
    uint64_t callbackCount = 0;
};

/**
 * Pure C++17 TB-303 synthesizer + FX chain with zero Android/Oboe dependencies.
 *
 * Signal chain:
 *   PolyBLEP TB-303 (Saw/Square + 4-pole ladder LP) -> Mod Filter (Cutoff LFO)
 *   -> Oversampled Waveshaper Distortion -> Stereo Ping-Pong Delay
 *   -> Soft-Knee Bus Compressor -> Master Limiter -> Master Level
 *
 * Real-time audio-thread contract:
 * - Zero heap allocations inside render() (delay line is preallocated in constructor)
 * - Zero mutex locks inside render()
 * - Zero syscalls or logging inside render()
 */
class Jam303Dsp {
public:
    static constexpr size_t kNumSteps = 16;
    static constexpr size_t kNoteQueueCapacity = 64; // power of two
    static constexpr size_t kScopeSize = 128;
    static constexpr size_t kMaxDelaySamples = 48000u * 8u; // 8s @ 48kHz / 4s @ 96kHz

    static constexpr uint32_t packStep(
        uint8_t noteIdx,
        uint8_t octave,
        bool gate,
        bool accent,
        bool slide) {
        return (static_cast<uint32_t>(noteIdx & 0x0Fu)) |
               (static_cast<uint32_t>(octave & 0x07u) << 4) |
               (gate ? (1u << 8) : 0u) |
               (accent ? (1u << 9) : 0u) |
               (slide ? (1u << 10) : 0u);
    }

    Jam303Dsp();

    void setSampleRate(float sampleRate);
    float sampleRate() const { return sampleRate_.load(std::memory_order_relaxed); }

    void setTransport(bool isPlaying, double bpm, double beat);

    void setSynthParams(
        float tuneCents,
        float cutoffHz,
        float resonanceQ,
        float envMod,
        float decaySec,
        float accent,
        int32_t waveform,
        float masterLevel,
        float swingPct);

    void setModParams(
        float cutoffLfoAmount,
        float cutoffLfoPhaseDeg,
        float cutoffLfoRateBeats,
        float resLfoAmount,
        float resLfoPhaseDeg,
        float resLfoRateBeats);

    void setFxParams(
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
        float limMakeup);

    void setStep(int32_t index, uint32_t packed);
    void setAllSteps(const uint32_t* packedSteps, size_t count);

    /// Lock-free SPSC producer for live Note On/Off triggers.
    bool pushNote(uint8_t midiNote, uint8_t velocity, bool isOn);

    /// Lock-free SPSC consumer (audio thread or unit tests).
    bool popNote(NoteEvent& outEvent);

    /// Render interleaved stereo (or mono/N-ch) float PCM frames.
    void render(float* output, int32_t numFrames, int32_t numChannels);

    Jam303Telemetry getTelemetry() const;
    void copyScope(float* out, int32_t count) const;

    static float midiNoteToFreq(float midiNote);

private:
    struct UnpackedStep {
        uint8_t noteIdx = 0;
        uint8_t octave = 2;
        bool gate = false;
        bool accent = false;
        bool slide = false;
    };

    static UnpackedStep unpackStep(uint32_t packed);
    static float polyBlep(float t, float dt);
    float processLadderFilter(float input, float cutoffHz, float resonanceNorm, float invSr);
    float processModFilter(float input, float cutoffHz, float invSr);
    float processDistortion(float input, float drive, int32_t oversample, float dryWet);
    void triggerVoice(float targetMidi, bool accent, bool slide, bool fromSequencer, float envVel);
    void releaseVoice();
    void triggerStep(int32_t stepIndex, double stepDurationSec);
    double beatForAbsoluteStep(int32_t absoluteStep, double swingPct) const;

    // Preallocated fixed buffers (never resized in render()).
    std::vector<float> delayBufL_;
    std::vector<float> delayBufR_;
    size_t delayWriteIdx_ = 0;
    float smoothedDelaySamples_ = 18000.0f;

    std::array<std::atomic<float>, kScopeSize> scopeBuf_{};
    std::atomic<size_t> scopeWriteIdx_{0};
    uint32_t scopeDecimCounter_ = 0;

    std::array<std::atomic<uint32_t>, kNumSteps> steps_{};

    // Lock-free SPSC note queue.
    std::array<NoteEvent, kNoteQueueCapacity> noteQueue_{};
    std::atomic<size_t> noteWriteIdx_{0};
    std::atomic<size_t> noteReadIdx_{0};

    // Transport atomics.
    std::atomic<float> sampleRate_{48000.0f};
    std::atomic<bool> isPlaying_{false};
    std::atomic<double> bpm_{124.0};
    std::atomic<double> targetBeat_{0.0};
    std::atomic<uint64_t> transportGen_{0};

    // TB-303 synth atomics.
    std::atomic<float> tuneCents_{0.0f};
    std::atomic<float> cutoffHz_{400.0f};
    std::atomic<float> resonanceQ_{7.0f};
    std::atomic<float> envMod_{0.6f};
    std::atomic<float> decaySec_{0.3f};
    std::atomic<float> accent_{0.8f};
    std::atomic<int32_t> waveform_{static_cast<int32_t>(Waveform::Saw)};
    std::atomic<float> masterLevel_{0.85f};
    std::atomic<float> swingPct_{0.0f};

    // LFO atomics.
    std::atomic<float> cutoffLfoAmount_{0.0f};
    std::atomic<float> cutoffLfoPhaseDeg_{0.0f};
    std::atomic<float> cutoffLfoRateBeats_{1.0f};
    std::atomic<float> resLfoAmount_{0.0f};
    std::atomic<float> resLfoPhaseDeg_{0.0f};
    std::atomic<float> resLfoRateBeats_{1.0f};

    // FX atomics.
    std::atomic<float> delayBeats_{0.75f};
    std::atomic<float> delayFeedback_{0.3f};
    std::atomic<float> delayAmount_{0.25f};
    std::atomic<int32_t> distOversample_{1};
    std::atomic<float> distDrive_{0.35f};
    std::atomic<float> distDryWet_{0.6f};
    std::atomic<float> compThresholdDb_{0.0f};
    std::atomic<float> compKneeDb_{0.0f};
    std::atomic<float> compRatio_{1.0f};
    std::atomic<float> compAttackSec_{0.02f};
    std::atomic<float> compReleaseSec_{0.2f};
    std::atomic<float> limThresholdDb_{-1.0f};
    std::atomic<float> limMakeup_{2.0f};

    // Telemetry atomics.
    std::atomic<int32_t> activeStep_{-1};
    std::atomic<float> peakLevel_{0.0f};
    std::atomic<float> compReductionDb_{0.0f};
    std::atomic<float> limiterReductionDb_{0.0f};
    std::atomic<uint64_t> callbackCount_{0};

    // Audio-thread-only state.
    bool audioWasPlaying_ = false;
    uint64_t lastTransportGen_ = 0;
    double currentBeat_ = 0.0;
    int32_t lastTriggeredStep_ = -1;
    double noteRemainingSec_ = 0.0;

    // Oscillator & envelope state.
    float oscPhase_ = 0.0f;
    float currentMidi_ = 36.0f;
    float targetMidi_ = 36.0f;
    bool slideActive_ = false;
    bool voiceHeld_ = false;
    bool voiceAccent_ = false;
    bool voiceFromSequencer_ = false;
    float voiceVelocity_ = 1.0f;
    float ampEnv_ = 0.0f;
    float filterEnv_ = 0.0f;
    int32_t heldNote_ = -1;

    // 4-pole ladder filter state.
    float s1_ = 0.0f;
    float s2_ = 0.0f;
    float s3_ = 0.0f;
    float s4_ = 0.0f;

    // Post-303 modulation filter state (2-pole SVF).
    float modLow_ = 0.0f;
    float modBand_ = 0.0f;

    // Distortion oversampling previous sample.
    float distPrevSample_ = 0.0f;

    // Compressor & limiter envelopes.
    float compEnvDb_ = -96.0f;
    float limEnv_ = 1.0f;
};

} // namespace jamconnect::jam303
