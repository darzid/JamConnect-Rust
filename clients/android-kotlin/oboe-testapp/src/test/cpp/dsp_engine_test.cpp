#include "../../main/cpp/dsp_engine.h"

#include <cassert>
#include <cmath>
#include <cstdio>
#include <vector>

using jamconnect::oboe_testapp::DspEngine;
using jamconnect::oboe_testapp::NoteEvent;
using jamconnect::oboe_testapp::Waveform;

namespace {

float computeRms(const std::vector<float>& buffer) {
    double sumSq = 0.0;
    for (float s : buffer) {
        assert(std::isfinite(s));
        assert(std::fabs(s) <= 1.0001f);
        sumSq += static_cast<double>(s) * static_cast<double>(s);
    }
    return static_cast<float>(std::sqrt(sumSq / static_cast<double>(buffer.size())));
}

void testSilentWhenStoppedAndGainZero() {
    DspEngine engine;
    engine.setSampleRate(48000.0f);
    engine.setTransport(false, 120.0, 0.0);
    engine.setParams(900.0f, 0.45f, 240.0f, static_cast<int32_t>(Waveform::Saw), 0.7f, true, true);

    std::vector<float> buf(512 * 2, 1.0f);
    engine.render(buf.data(), 512, 2);
    assert(computeRms(buf) == 0.0f);
    assert(engine.getTelemetry().activeStep == -1);
    assert(engine.getTelemetry().callbackCount == 1);

    // Zero gain must also remain silent even while playing.
    engine.setTransport(true, 120.0, 0.0);
    engine.setParams(900.0f, 0.45f, 240.0f, static_cast<int32_t>(Waveform::Saw), 0.0f, true, true);
    engine.render(buf.data(), 512, 2);
    assert(computeRms(buf) == 0.0f);
}

void testNoteTriggerEnergyAndDecay() {
    DspEngine engine;
    engine.setSampleRate(48000.0f);
    engine.setTransport(false, 120.0, 0.0);
    engine.setParams(1200.0f, 0.5f, 90.0f, static_cast<int32_t>(Waveform::Saw), 0.8f, false, false);

    assert(engine.pushNote(36, 120));

    std::vector<float> head(256 * 2, 0.0f);
    engine.render(head.data(), 256, 2);
    const float headRms = computeRms(head);
    assert(headRms > 0.05f);
    assert(engine.getTelemetry().peakLevel > 0.05f);

    // After ~1 second with a 90 ms decay, tail energy must have decayed near silence.
    std::vector<float> tail(256 * 2, 0.0f);
    for (int i = 0; i < 180; ++i) {
        engine.render(tail.data(), 256, 2);
    }
    const float tailRms = computeRms(tail);
    assert(tailRms < headRms * 0.05f);
}

void testSpscRingBufferCapacityAndDropSafety() {
    DspEngine engine;
    size_t pushed = 0;
    for (int i = 0; i < 100; ++i) {
        if (engine.pushNote(static_cast<uint8_t>(i & 0x7F), 100)) {
            ++pushed;
        }
    }
    assert(pushed == DspEngine::kNoteQueueCapacity - 1);

    NoteEvent ev{};
    size_t popped = 0;
    while (engine.popNote(ev)) {
        assert(ev.midiNote == static_cast<uint8_t>(popped & 0x7F));
        assert(ev.velocity == 100);
        ++popped;
    }
    assert(popped == pushed);
}

void testBeatProgressionCyclesStepsAndTriggersMetronome() {
    DspEngine engine;
    engine.setSampleRate(48000.0f);
    engine.setTransport(true, 120.0, 0.0); // 2 beats/sec = 8 steps/sec = 6000 frames/step
    engine.setParams(800.0f, 0.4f, 180.0f, static_cast<int32_t>(Waveform::Saw), 0.7f, true, false);

    std::vector<float> buf(600 * 2, 0.0f);
    std::vector<bool> seen(16, false);

    // Render 2.1 seconds (100,800 frames > 16 steps).
    for (int block = 0; block < 168; ++block) {
        engine.render(buf.data(), 600, 2);
        const float rms = computeRms(buf);
        if (block == 0) {
            // Downbeat kick on step 0 must produce energy even with pattern disabled.
            assert(rms > 0.05f);
        }
        const int32_t step = engine.getTelemetry().activeStep;
        if (step >= 0 && step < 16) {
            seen[static_cast<size_t>(step)] = true;
        }
    }

    for (int s = 0; s < 16; ++s) {
        assert(seen[static_cast<size_t>(s)]);
    }
}

void testWaveformsAndExtremeParametersStayFinite() {
    DspEngine engine;
    engine.setSampleRate(48000.0f);
    engine.setTransport(false, 120.0, 0.0);

    std::vector<float> sawBuf(512 * 2, 0.0f);
    engine.setParams(6000.0f, 0.92f, 900.0f, static_cast<int32_t>(Waveform::Saw), 1.0f, false, false);
    assert(engine.pushNote(45, 127));
    engine.render(sawBuf.data(), 512, 2);
    const float sawRms = computeRms(sawBuf);
    assert(sawRms > 0.01f);

    DspEngine sqEngine;
    sqEngine.setSampleRate(48000.0f);
    sqEngine.setTransport(false, 120.0, 0.0);
    std::vector<float> sqBuf(512 * 2, 0.0f);
    sqEngine.setParams(6000.0f, 0.92f, 900.0f, static_cast<int32_t>(Waveform::Square), 1.0f, false, false);
    assert(sqEngine.pushNote(45, 127));
    sqEngine.render(sqBuf.data(), 512, 2);
    const float sqRms = computeRms(sqBuf);
    assert(sqRms > 0.01f);

    // Saw and Square outputs must differ measurably.
    float diffSum = 0.0f;
    for (size_t i = 0; i < sawBuf.size(); ++i) {
        diffSum += std::fabs(sawBuf[i] - sqBuf[i]);
    }
    assert(diffSum > 1.0f);
}

} // namespace

int main() {
    testSilentWhenStoppedAndGainZero();
    testNoteTriggerEnergyAndDecay();
    testSpscRingBufferCapacityAndDropSafety();
    testBeatProgressionCyclesStepsAndTriggersMetronome();
    testWaveformsAndExtremeParametersStayFinite();
    std::printf("dsp_engine_test: all 5 tests passed\n");
    return 0;
}
