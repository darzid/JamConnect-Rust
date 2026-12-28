#include "jam303_oboe_engine.h"

#include <android/log.h>

namespace jamconnect::jam303 {

namespace {
constexpr const char* kLogTag = "Jam303Oboe";
} // namespace

Jam303OboeEngine::~Jam303OboeEngine() {
    stop();
}

bool Jam303OboeEngine::start() {
    std::lock_guard<std::mutex> lock(controlMutex_);
    shouldBeRunning_.store(true, std::memory_order_release);
    if (stream_ != nullptr && isRunning_.load(std::memory_order_relaxed)) {
        return true;
    }
    return openAndStartLocked();
}

void Jam303OboeEngine::stop() {
    std::lock_guard<std::mutex> lock(controlMutex_);
    shouldBeRunning_.store(false, std::memory_order_release);
    isRunning_.store(false, std::memory_order_release);
    if (stream_ != nullptr) {
        stream_->stop();
        stream_->close();
        stream_.reset();
    }
}

bool Jam303OboeEngine::openAndStartLocked() {
    if (stream_ != nullptr) {
        stream_->stop();
        stream_->close();
        stream_.reset();
    }

    oboe::AudioStreamBuilder builder;
    builder.setDirection(oboe::Direction::Output)
        ->setPerformanceMode(oboe::PerformanceMode::LowLatency)
        ->setSharingMode(oboe::SharingMode::Exclusive)
        ->setFormat(oboe::AudioFormat::Float)
        ->setChannelCount(oboe::ChannelCount::Stereo)
        ->setUsage(oboe::Usage::Media)
        ->setContentType(oboe::ContentType::Music)
        ->setSampleRateConversionQuality(oboe::SampleRateConversionQuality::Medium)
        ->setDataCallback(this)
        ->setErrorCallback(this);

    oboe::Result result = builder.openStream(stream_);
    if (result != oboe::Result::OK || stream_ == nullptr) {
        __android_log_print(
            ANDROID_LOG_ERROR,
            kLogTag,
            "Failed to open Oboe stream: %s",
            oboe::convertToText(result));
        stream_.reset();
        isRunning_.store(false, std::memory_order_release);
        return false;
    }

    const int32_t sr = stream_->getSampleRate();
    const int32_t burst = stream_->getFramesPerBurst();
    const bool isAAudio = stream_->getAudioApi() == oboe::AudioApi::AAudio;
    const bool isExclusive = stream_->getSharingMode() == oboe::SharingMode::Exclusive;

    dsp_.setSampleRate(static_cast<float>(sr));
    cachedSampleRate_.store(sr, std::memory_order_relaxed);
    cachedFramesPerBurst_.store(burst, std::memory_order_relaxed);
    cachedIsAAudio_.store(isAAudio, std::memory_order_relaxed);
    cachedIsExclusive_.store(isExclusive, std::memory_order_relaxed);

    result = stream_->requestStart();
    if (result != oboe::Result::OK) {
        __android_log_print(
            ANDROID_LOG_ERROR,
            kLogTag,
            "Failed to start Oboe stream: %s",
            oboe::convertToText(result));
        stream_->close();
        stream_.reset();
        isRunning_.store(false, std::memory_order_release);
        return false;
    }

    isRunning_.store(true, std::memory_order_release);
    __android_log_print(
        ANDROID_LOG_INFO,
        kLogTag,
        "JAM303 Oboe started: api=%s mode=%s sr=%d burst=%d",
        isAAudio ? "AAudio" : "OpenSLES",
        isExclusive ? "Exclusive" : "Shared",
        sr,
        burst);
    return true;
}

Jam303OboeTelemetry Jam303OboeEngine::getTelemetry() const {
    const Jam303Telemetry t = dsp_.getTelemetry();
    int32_t xruns = 0;
    {
        std::lock_guard<std::mutex> lock(controlMutex_);
        if (stream_ != nullptr) {
            const auto res = stream_->getXRunCount();
            if (res) {
                xruns = res.value();
            }
        }
    }
    return Jam303OboeTelemetry{
        static_cast<float>(cachedSampleRate_.load(std::memory_order_relaxed)),
        static_cast<float>(cachedFramesPerBurst_.load(std::memory_order_relaxed)),
        cachedIsAAudio_.load(std::memory_order_relaxed) ? 1.0f : 0.0f,
        cachedIsExclusive_.load(std::memory_order_relaxed) ? 1.0f : 0.0f,
        static_cast<float>(xruns),
        static_cast<float>(t.activeStep),
        t.peakLevel,
        t.compReductionDb,
        t.limiterReductionDb,
        isRunning_.load(std::memory_order_relaxed) ? 1.0f : 0.0f,
        static_cast<float>(t.callbackCount),
    };
}

oboe::DataCallbackResult Jam303OboeEngine::onAudioReady(
    oboe::AudioStream* oboeStream,
    void* audioData,
    int32_t numFrames) {
    if (oboeStream == nullptr || audioData == nullptr || numFrames <= 0) {
        return oboe::DataCallbackResult::Continue;
    }
    dsp_.render(static_cast<float*>(audioData), numFrames, oboeStream->getChannelCount());
    return oboe::DataCallbackResult::Continue;
}

void Jam303OboeEngine::onErrorAfterClose(
    oboe::AudioStream* /*oboeStream*/,
    oboe::Result error) {
    __android_log_print(
        ANDROID_LOG_WARN,
        kLogTag,
        "JAM303 Oboe stream error: %s",
        oboe::convertToText(error));
    isRunning_.store(false, std::memory_order_release);

    if (error == oboe::Result::ErrorDisconnected &&
        shouldBeRunning_.load(std::memory_order_acquire)) {
        std::lock_guard<std::mutex> lock(controlMutex_);
        if (shouldBeRunning_.load(std::memory_order_acquire)) {
            openAndStartLocked();
        }
    }
}

} // namespace jamconnect::jam303
