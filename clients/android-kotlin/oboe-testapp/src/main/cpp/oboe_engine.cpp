#include "oboe_engine.h"

#include <android/log.h>

namespace jamconnect::oboe_testapp {

namespace {
constexpr const char* kLogTag = "JamConnectOboe";
} // namespace

OboeEngine::~OboeEngine() {
    stop();
}

bool OboeEngine::start() {
    std::lock_guard<std::mutex> lock(controlMutex_);
    shouldBeRunning_.store(true, std::memory_order_release);
    if (stream_ != nullptr && isRunning_.load(std::memory_order_relaxed)) {
        return true;
    }
    return openAndStartLocked();
}

void OboeEngine::stop() {
    std::lock_guard<std::mutex> lock(controlMutex_);
    shouldBeRunning_.store(false, std::memory_order_release);
    isRunning_.store(false, std::memory_order_release);
    if (stream_ != nullptr) {
        stream_->stop();
        stream_->close();
        stream_.reset();
    }
}

bool OboeEngine::openAndStartLocked() {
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
            "Failed to open Oboe output stream: %s",
            oboe::convertToText(result));
        isRunning_.store(false, std::memory_order_release);
        stream_.reset();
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
            "Failed to start Oboe output stream: %s",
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
        "Oboe started: api=%s mode=%s sr=%d burst=%d ch=%d",
        isAAudio ? "AAudio" : "OpenSLES",
        isExclusive ? "Exclusive" : "Shared",
        sr,
        burst,
        stream_->getChannelCount());
    return true;
}

void OboeEngine::setTransport(bool isPlaying, double bpm, double beat) {
    dsp_.setTransport(isPlaying, bpm, beat);
}

void OboeEngine::setParams(
    float cutoffHz,
    float resonance,
    float decayMs,
    int32_t waveform,
    float masterGain,
    bool metronomeEnabled,
    bool patternEnabled) {
    dsp_.setParams(
        cutoffHz,
        resonance,
        decayMs,
        waveform,
        masterGain,
        metronomeEnabled,
        patternEnabled);
}

void OboeEngine::setStepMask(uint16_t mask) {
    dsp_.setStepMask(mask);
}

bool OboeEngine::triggerNote(uint8_t midiNote, uint8_t velocity) {
    return dsp_.pushNote(midiNote, velocity);
}

OboeTelemetry OboeEngine::getTelemetry() const {
    const DspTelemetry dspTel = dsp_.getTelemetry();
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

    return OboeTelemetry{
        static_cast<float>(cachedSampleRate_.load(std::memory_order_relaxed)),
        static_cast<float>(cachedFramesPerBurst_.load(std::memory_order_relaxed)),
        cachedIsAAudio_.load(std::memory_order_relaxed) ? 1.0f : 0.0f,
        cachedIsExclusive_.load(std::memory_order_relaxed) ? 1.0f : 0.0f,
        static_cast<float>(xruns),
        static_cast<float>(dspTel.activeStep),
        dspTel.peakLevel,
        isRunning_.load(std::memory_order_relaxed) ? 1.0f : 0.0f,
        static_cast<float>(dspTel.callbackCount),
    };
}

oboe::DataCallbackResult OboeEngine::onAudioReady(
    oboe::AudioStream* oboeStream,
    void* audioData,
    int32_t numFrames) {
    if (oboeStream == nullptr || audioData == nullptr || numFrames <= 0) {
        return oboe::DataCallbackResult::Continue;
    }
    const int32_t channelCount = oboeStream->getChannelCount();
    dsp_.render(static_cast<float*>(audioData), numFrames, channelCount);
    return oboe::DataCallbackResult::Continue;
}

void OboeEngine::onErrorAfterClose(
    oboe::AudioStream* /*oboeStream*/,
    oboe::Result error) {
    __android_log_print(
        ANDROID_LOG_WARN,
        kLogTag,
        "Oboe stream closed with error: %s",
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

} // namespace jamconnect::oboe_testapp
