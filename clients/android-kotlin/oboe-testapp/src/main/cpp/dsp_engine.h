#pragma once

#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>

namespace jamconnect::oboe_testapp {

enum class Waveform : int32_t {
    Saw = 0,
    Square = 1,
};

struct NoteEvent {
    uint8_t midiNote = 0;
    uint8_t velocity = 0;
};

struct DspTelemetry {
    int32_t activeStep = -1;
    float peakLevel = 0.0f;
    uint64_t callbackCount = 0;
};

/**
 * Pure C++17 real-time DSP engine with zero Android/Oboe dependencies.
 *
 * Audio-thread contract:
 * - Zero heap allocations
 * - Zero mutex locks
 * - Zero syscalls or logging inside render()
 *
 * Control methods may be called from a UI/control thread; the MIDI note queue is a
 * single-producer, single-consumer (SPSC) lock-free ring buffer.
 */
class DspEngine {
public:
    static constexpr size_t kNoteQueueCapacity = 64; // power of two
    static constexpr uint16_t kDefaultStepMask = 0b1010110110110101u;
    static constexpr float kMinCutoffHz = 80.0f;
    static constexpr float kMaxCutoffHz = 6000.0f;
    static constexpr float kMinResonance = 0.05f;
    static constexpr float kMaxResonance = 0.92f;
    static constexpr float kMinDecayMs = 40.0f;
    static constexpr float kMaxDecayMs = 900.0f;
    static constexpr double kMinBpm = 60.0;
    static constexpr double kMaxBpm = 200.0;

    DspEngine();

    void setSampleRate(float sampleRate);
    float sampleRate() const { return sampleRate_.load(std::memory_order_relaxed); }

    void setTransport(bool isPlaying, double bpm, double beat);
    void setParams(
        float cutoffHz,
        float resonance,
        float decayMs,
        int32_t waveform,
        float masterGain,
        bool metronomeEnabled,
        bool patternEnabled);
    void setStepMask(uint16_t mask);

    /// Lock-free SPSC producer; returns false if the queue is full (oldest notes preserved).
    bool pushNote(uint8_t midiNote, uint8_t velocity);

    /// Lock-free SPSC consumer (audio thread or unit test).
    bool popNote(NoteEvent& outEvent);

    /// Render interleaved float PCM frames. Safe for real-time audio callbacks.
    void render(float* output, int32_t numFrames, int32_t numChannels);

    DspTelemetry getTelemetry() const;

    static float midiNoteToFreq(uint8_t midiNote);

private:
    void triggerAcidVoice(uint8_t midiNote, float velocityNorm);
    void triggerMetronomeVoice(bool accentDownbeat);
    void advanceStep(int32_t stepIndex);

    // Atomic parameters shared from control thread to audio thread.
    std::atomic<float> sampleRate_{48000.0f};
    std::atomic<float> cutoffHz_{900.0f};
    std::atomic<float> resonance_{0.45f};
    std::atomic<float> decayMs_{240.0f};
    std::atomic<int32_t> waveform_{static_cast<int32_t>(Waveform::Saw)};
    std::atomic<float> masterGain_{0.65f};
    std::atomic<bool> metronomeEnabled_{true};
    std::atomic<bool> patternEnabled_{true};
    std::atomic<uint16_t> stepMask_{kDefaultStepMask};

    std::atomic<bool> isPlaying_{false};
    std::atomic<double> bpm_{120.0};
    std::atomic<double> targetBeat_{0.0};
    std::atomic<uint64_t> transportGeneration_{0};

    // Lock-free SPSC ring buffer for incoming MIDI note triggers.
    std::array<NoteEvent, kNoteQueueCapacity> noteQueue_{};
    std::atomic<size_t> noteWriteIdx_{0};
    std::atomic<size_t> noteReadIdx_{0};

    // Atomic telemetry read by UI/control thread.
    std::atomic<int32_t> activeStep_{-1};
    std::atomic<float> peakLevel_{0.0f};
    std::atomic<uint64_t> callbackCount_{0};

    // Audio-thread-only state.
    bool audioWasPlaying_ = false;
    uint64_t lastTransportGen_ = 0;
    double currentBeat_ = 0.0;
    int32_t lastTriggeredStep_ = -1;

    // 303-style acid voice state.
    float acidPhase_ = 0.0f;
    float acidFreq_ = 55.0f;
    float acidAmpEnv_ = 0.0f;
    float acidFilterEnv_ = 0.0f;
    float acidVelocity_ = 0.0f;
    float svfLow_ = 0.0f;
    float svfBand_ = 0.0f;

    // 909-style metronome kick / tick state.
    float kickPhase_ = 0.0f;
    float kickAmpEnv_ = 0.0f;
    float kickPitchEnv_ = 0.0f;
    float tickPhase_ = 0.0f;
    float tickAmpEnv_ = 0.0f;

    static constexpr std::array<uint8_t, 16> kPatternNotes = {
        36, 36, 48, 36, 39, 36, 43, 36,
        36, 41, 36, 48, 36, 43, 41, 39,
    };
};

} // namespace jamconnect::oboe_testapp
