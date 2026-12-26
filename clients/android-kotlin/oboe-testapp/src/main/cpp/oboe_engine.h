#pragma once

#include "dsp_engine.h"

#include <atomic>
#include <cstdint>
#include <memory>
#include <mutex>
#include <oboe/Oboe.h>

namespace jamconnect::oboe_testapp {

struct OboeTelemetry {
    float sampleRate = 0.0f;
    float framesPerBurst = 0.0f;
    float isAAudio = 0.0f;
    float isExclusive = 0.0f;
    float xRunCount = 0.0f;
    float activeStep = -1.0f;
    float peakLevel = 0.0f;
    float isRunning = 0.0f;
    float callbackCount = 0.0f;
};

/**
 * Manages a low-latency Google Oboe output stream feeding DspEngine::render().
 *
 * The control mutex is only acquired on start()/stop()/disconnect recovery threads —
 * never inside onAudioReady().
 */
class OboeEngine : public oboe::AudioStreamDataCallback,
                   public oboe::AudioStreamErrorCallback {
public:
    OboeEngine() = default;
    ~OboeEngine() override;

    bool start();
    void stop();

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
    bool triggerNote(uint8_t midiNote, uint8_t velocity);

    OboeTelemetry getTelemetry() const;

    oboe::DataCallbackResult onAudioReady(
        oboe::AudioStream* oboeStream,
        void* audioData,
        int32_t numFrames) override;

    void onErrorAfterClose(
        oboe::AudioStream* oboeStream,
        oboe::Result error) override;

private:
    bool openAndStartLocked();

    DspEngine dsp_;
    mutable std::mutex controlMutex_;
    std::shared_ptr<oboe::AudioStream> stream_;
    std::atomic<bool> shouldBeRunning_{false};
    std::atomic<bool> isRunning_{false};
    std::atomic<int32_t> cachedSampleRate_{48000};
    std::atomic<int32_t> cachedFramesPerBurst_{0};
    std::atomic<bool> cachedIsAAudio_{false};
    std::atomic<bool> cachedIsExclusive_{false};
};

} // namespace jamconnect::oboe_testapp
