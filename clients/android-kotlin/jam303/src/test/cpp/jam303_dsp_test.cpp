#include "../../main/cpp/jam303_dsp.h"

#include <cassert>
#include <cmath>
#include <cstdio>
#include <vector>

using jamconnect::jam303::Jam303Dsp;
using jamconnect::jam303::NoteEvent;
using jamconnect::jam303::Waveform;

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

void testSilentWhenStoppedAndZeroLevel() {
    Jam303Dsp dsp;
    dsp.setSampleRate(48000.0f);
    dsp.setTransport(false, 124.0, 0.0);

    std::vector<float> buf(512 * 2, 1.0f);
    dsp.render(buf.data(), 512, 2);
    assert(computeRms(buf) == 0.0f);
    assert(dsp.getTelemetry().activeStep == -1);
    assert(dsp.getTelemetry().callbackCount == 1);

    dsp.setTransport(true, 124.0, 0.0);
    dsp.setSynthParams(0.0f, 600.0f, 7.0f, 0.6f, 0.3f, 0.8f, static_cast<int32_t>(Waveform::Saw), 0.0f, 0.0f);
    dsp.render(buf.data(), 512, 2);
    assert(computeRms(buf) == 0.0f);
}

void testLiveNoteOnOffAndScopePopulates() {
    Jam303Dsp dsp;
    dsp.setSampleRate(48000.0f);
    dsp.setTransport(false, 124.0, 0.0);
    dsp.setFxParams(0.5f, 0.0f, 0.0f, 1, 0.2f, 0.5f, 0.0f, 0.0f, 1.0f, 0.02f, 0.2f, -1.0f, 2.0f);
    dsp.setSynthParams(0.0f, 1200.0f, 10.0f, 0.8f, 0.35f, 0.9f, static_cast<int32_t>(Waveform::Saw), 0.9f, 0.0f);

    assert(dsp.pushNote(36, 120, true));
    std::vector<float> buf(512 * 2, 0.0f);
    dsp.render(buf.data(), 512, 2);
    const float onRms = computeRms(buf);
    assert(onRms > 0.05f);

    std::vector<float> scope(Jam303Dsp::kScopeSize, 0.0f);
    dsp.copyScope(scope.data(), static_cast<int32_t>(scope.size()));
    float scopeMax = 0.0f;
    for (float v : scope) {
        assert(std::isfinite(v));
        scopeMax = std::max(scopeMax, std::fabs(v));
    }
    assert(scopeMax > 0.01f);

    assert(dsp.pushNote(36, 0, false));
    for (int i = 0; i < 120; ++i) {
        dsp.render(buf.data(), 512, 2);
    }
    assert(computeRms(buf) < onRms * 0.05f);
}

void testOversampledDistortionDelayTailAndDynamics() {
    Jam303Dsp dsp;
    dsp.setSampleRate(48000.0f);
    dsp.setTransport(false, 120.0, 0.0); // 16n = 0.125s = 6000 samples
    dsp.setSynthParams(0.0f, 2000.0f, 16.0f, 0.9f, 0.12f, 1.0f, static_cast<int32_t>(Waveform::Square), 0.95f, 0.0f);
    dsp.setModParams(0.5f, 45.0f, 1.0f, 0.4f, 90.0f, 0.5f);
    dsp.setFxParams(
        0.25f, // 16n delay -> 6000 samples (0.125s)
        0.65f,
        0.75f,
        4, // 4x oversampling
        0.85f,
        0.8f,
        -24.0f,
        6.0f,
        8.0f,
        0.005f,
        0.1f,
        -3.0f,
        4.0f);

    assert(dsp.pushNote(40, 127, true));
    std::vector<float> buf(500 * 2, 0.0f);
    dsp.render(buf.data(), 500, 2);
    assert(computeRms(buf) > 0.05f);
    assert(dsp.getTelemetry().compReductionDb > 0.1f);
    assert(dsp.getTelemetry().limiterReductionDb >= 0.0f);

    // Release and advance past delay time; ping-pong delay must produce audible tail.
    assert(dsp.pushNote(40, 0, false));
    float maxTailRms = 0.0f;
    for (int i = 0; i < 40; ++i) {
        dsp.render(buf.data(), 500, 2);
        if (i >= 10 && i <= 25) {
            maxTailRms = std::max(maxTailRms, computeRms(buf));
        }
    }
    assert(maxTailRms > 0.01f);
}

void testSequencerSwingAndFull16StepCycle() {
    Jam303Dsp dsp;
    dsp.setSampleRate(48000.0f);
    dsp.setTransport(true, 120.0, 0.0); // 16 steps = 2.0s = 96,000 samples
    dsp.setSynthParams(0.0f, 900.0f, 8.0f, 0.6f, 0.25f, 0.8f, static_cast<int32_t>(Waveform::Saw), 0.8f, 35.0f);

    std::vector<bool> seen(16, false);
    std::vector<float> buf(480 * 2, 0.0f); // 10ms blocks
    int step1BlockSwing = -1;

    for (int block = 0; block < 230; ++block) {
        dsp.render(buf.data(), 480, 2);
        (void)computeRms(buf);
        const int32_t s = dsp.getTelemetry().activeStep;
        if (s >= 0 && s < 16) {
            seen[static_cast<size_t>(s)] = true;
            if (s == 1 && step1BlockSwing < 0) step1BlockSwing = block;
        }
    }
    for (bool ok : seen) assert(ok);

    // Compare against 0% swing: odd step 1 must fire strictly later with 35% swing.
    Jam303Dsp straight;
    straight.setSampleRate(48000.0f);
    straight.setTransport(true, 120.0, 0.0);
    straight.setSynthParams(0.0f, 900.0f, 8.0f, 0.6f, 0.25f, 0.8f, static_cast<int32_t>(Waveform::Saw), 0.8f, 0.0f);
    int step1BlockStraight = -1;
    for (int block = 0; block < 40; ++block) {
        straight.render(buf.data(), 480, 2);
        if (straight.getTelemetry().activeStep == 1 && step1BlockStraight < 0) {
            step1BlockStraight = block;
        }
    }
    assert(step1BlockStraight > 0);
    assert(step1BlockSwing > step1BlockStraight);
}

void testSpscQueueOverflowSafety() {
    Jam303Dsp dsp;
    size_t pushed = 0;
    for (int i = 0; i < 100; ++i) {
        if (dsp.pushNote(static_cast<uint8_t>(i), 100, (i & 1) == 0)) {
            ++pushed;
        }
    }
    assert(pushed == Jam303Dsp::kNoteQueueCapacity - 1u);

    NoteEvent ev{};
    size_t popped = 0;
    while (dsp.popNote(ev)) {
        assert(ev.midiNote == static_cast<uint8_t>(popped));
        ++popped;
    }
    assert(popped == pushed);
}

} // namespace

int main() {
    testSilentWhenStoppedAndZeroLevel();
    testLiveNoteOnOffAndScopePopulates();
    testOversampledDistortionDelayTailAndDynamics();
    testSequencerSwingAndFull16StepCycle();
    testSpscQueueOverflowSafety();
    std::printf("jam303_dsp_test: all 5 tests passed\n");
    return 0;
}
