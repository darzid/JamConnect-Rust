#pragma once

#include "jam303_dsp.h"

#include <atomic>
#include <cstdint>
#include <memory>
#include <mutex>
#include <oboe/Oboe.h>

namespace jamconnect::jam303 {

struct Jam303OboeTelemetry {
    float sampleRate = 48000.0f;
    float framesPerBurst = 0.0f;
    float isAAudio = 0.0f;
    float isExclusive = 0.0f;
    float xRunCount = 0.0f;
    float activeStep = -1.0f;
    float peakLevel = 0.0f;
    float compReductionDb = 0.0f;
    float limiterReductionDb = 0.0f;
    float isRunning = 0.0f;
    float callbackCount = 0.0f;
};

class Jam303OboeEngine : public oboe::AudioStreamDataCallback,
                         public oboe::AudioStreamErrorCallback {
public:
    Jam303OboeEngine() = default;
    ~Jam303OboeEngine() override;

    bool start();
    void stop();

    Jam303Dsp& dsp() { return dsp_; }
    const Jam303Dsp& dsp() const { return dsp_; }

    Jam303OboeTelemetry getTelemetry() const;

    oboe::DataCallbackResult onAudioReady(
        oboe::AudioStream* oboeStream,
        void* audioData,
        int32_t numFrames) override;

    void onErrorAfterClose(
        oboe::AudioStream* oboeStream,
        oboe::Result error) override;

private:
    bool openAndStartLocked();

    Jam303Dsp dsp_;
    mutable std::mutex controlMutex_;
    std::shared_ptr<oboe::AudioStream> stream_;
    std::atomic<bool> shouldBeRunning_{false};
    std::atomic<bool> isRunning_{false};
    std::atomic<int32_t> cachedSampleRate_{48000};
    std::atomic<int32_t> cachedFramesPerBurst_{0};
    std::atomic<bool> cachedIsAAudio_{false};
    std::atomic<bool> cachedIsExclusive_{false};
};

} // namespace jamconnect::jam303
