#include "jam303_oboe_engine.h"

#include <jni.h>
#include <cstdint>

using jamconnect::jam303::Jam303Dsp;
using jamconnect::jam303::Jam303OboeEngine;
using jamconnect::jam303::Jam303OboeTelemetry;

namespace {
inline Jam303OboeEngine* fromHandle(jlong handle) {
    return reinterpret_cast<Jam303OboeEngine*>(handle);
}
} // namespace

extern "C" {

JNIEXPORT jlong JNICALL
Java_com_jamconnect_jam303_NativeJam303Engine_nativeCreate(
    JNIEnv* /*env*/,
    jobject /*thiz*/) {
    return reinterpret_cast<jlong>(new Jam303OboeEngine());
}

JNIEXPORT void JNICALL
Java_com_jamconnect_jam303_NativeJam303Engine_nativeDestroy(
    JNIEnv* /*env*/,
    jobject /*thiz*/,
    jlong handle) {
    delete fromHandle(handle);
}

JNIEXPORT jboolean JNICALL
Java_com_jamconnect_jam303_NativeJam303Engine_nativeStart(
    JNIEnv* /*env*/,
    jobject /*thiz*/,
    jlong handle) {
    auto* engine = fromHandle(handle);
    return (engine != nullptr && engine->start()) ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT void JNICALL
Java_com_jamconnect_jam303_NativeJam303Engine_nativeStop(
    JNIEnv* /*env*/,
    jobject /*thiz*/,
    jlong handle) {
    auto* engine = fromHandle(handle);
    if (engine != nullptr) {
        engine->stop();
    }
}

JNIEXPORT void JNICALL
Java_com_jamconnect_jam303_NativeJam303Engine_nativeSetTransport(
    JNIEnv* /*env*/,
    jobject /*thiz*/,
    jlong handle,
    jboolean isPlaying,
    jdouble bpm,
    jdouble beat) {
    auto* engine = fromHandle(handle);
    if (engine != nullptr) {
        engine->dsp().setTransport(isPlaying == JNI_TRUE, bpm, beat);
    }
}

JNIEXPORT void JNICALL
Java_com_jamconnect_jam303_NativeJam303Engine_nativeSetSynthParams(
    JNIEnv* /*env*/,
    jobject /*thiz*/,
    jlong handle,
    jfloat tuneCents,
    jfloat cutoffHz,
    jfloat resonanceQ,
    jfloat envMod,
    jfloat decaySec,
    jfloat accent,
    jint waveform,
    jfloat masterLevel,
    jfloat swingPct) {
    auto* engine = fromHandle(handle);
    if (engine != nullptr) {
        engine->dsp().setSynthParams(
            tuneCents,
            cutoffHz,
            resonanceQ,
            envMod,
            decaySec,
            accent,
            waveform,
            masterLevel,
            swingPct);
    }
}

JNIEXPORT void JNICALL
Java_com_jamconnect_jam303_NativeJam303Engine_nativeSetModParams(
    JNIEnv* /*env*/,
    jobject /*thiz*/,
    jlong handle,
    jfloat cutoffLfoAmount,
    jfloat cutoffLfoPhaseDeg,
    jfloat cutoffLfoRateBeats,
    jfloat resLfoAmount,
    jfloat resLfoPhaseDeg,
    jfloat resLfoRateBeats) {
    auto* engine = fromHandle(handle);
    if (engine != nullptr) {
        engine->dsp().setModParams(
            cutoffLfoAmount,
            cutoffLfoPhaseDeg,
            cutoffLfoRateBeats,
            resLfoAmount,
            resLfoPhaseDeg,
            resLfoRateBeats);
    }
}

JNIEXPORT void JNICALL
Java_com_jamconnect_jam303_NativeJam303Engine_nativeSetFxParams(
    JNIEnv* /*env*/,
    jobject /*thiz*/,
    jlong handle,
    jfloat delayBeats,
    jfloat delayFeedback,
    jfloat delayAmount,
    jint distOversample,
    jfloat distDrive,
    jfloat distDryWet,
    jfloat compThresholdDb,
    jfloat compKneeDb,
    jfloat compRatio,
    jfloat compAttackSec,
    jfloat compReleaseSec,
    jfloat limThresholdDb,
    jfloat limMakeup) {
    auto* engine = fromHandle(handle);
    if (engine != nullptr) {
        engine->dsp().setFxParams(
            delayBeats,
            delayFeedback,
            delayAmount,
            distOversample,
            distDrive,
            distDryWet,
            compThresholdDb,
            compKneeDb,
            compRatio,
            compAttackSec,
            compReleaseSec,
            limThresholdDb,
            limMakeup);
    }
}

JNIEXPORT void JNICALL
Java_com_jamconnect_jam303_NativeJam303Engine_nativeSetStep(
    JNIEnv* /*env*/,
    jobject /*thiz*/,
    jlong handle,
    jint index,
    jint packed) {
    auto* engine = fromHandle(handle);
    if (engine != nullptr) {
        engine->dsp().setStep(index, static_cast<uint32_t>(packed));
    }
}

JNIEXPORT void JNICALL
Java_com_jamconnect_jam303_NativeJam303Engine_nativeSetAllSteps(
    JNIEnv* env,
    jobject /*thiz*/,
    jlong handle,
    jintArray packedSteps) {
    auto* engine = fromHandle(handle);
    if (engine == nullptr || packedSteps == nullptr) {
        return;
    }
    const jsize len = env->GetArrayLength(packedSteps);
    if (len <= 0) return;
    jint temp[Jam303Dsp::kNumSteps]{};
    const jsize count = len < static_cast<jsize>(Jam303Dsp::kNumSteps)
        ? len
        : static_cast<jsize>(Jam303Dsp::kNumSteps);
    env->GetIntArrayRegion(packedSteps, 0, count, temp);
    uint32_t unsignedSteps[Jam303Dsp::kNumSteps]{};
    for (jsize i = 0; i < count; ++i) {
        unsignedSteps[i] = static_cast<uint32_t>(temp[i]);
    }
    engine->dsp().setAllSteps(unsignedSteps, static_cast<size_t>(count));
}

JNIEXPORT void JNICALL
Java_com_jamconnect_jam303_NativeJam303Engine_nativePushNote(
    JNIEnv* /*env*/,
    jobject /*thiz*/,
    jlong handle,
    jint midiNote,
    jint velocity,
    jboolean isOn) {
    auto* engine = fromHandle(handle);
    if (engine != nullptr) {
        const auto note = static_cast<uint8_t>(midiNote < 0 ? 0 : (midiNote > 127 ? 127 : midiNote));
        const auto vel = static_cast<uint8_t>(velocity < 0 ? 0 : (velocity > 127 ? 127 : velocity));
        engine->dsp().pushNote(note, vel, isOn == JNI_TRUE);
    }
}

JNIEXPORT jfloatArray JNICALL
Java_com_jamconnect_jam303_NativeJam303Engine_nativeGetTelemetry(
    JNIEnv* env,
    jobject /*thiz*/,
    jlong handle) {
    jfloatArray out = env->NewFloatArray(11);
    if (out == nullptr) return nullptr;
    auto* engine = fromHandle(handle);
    Jam303OboeTelemetry t{};
    if (engine != nullptr) {
        t = engine->getTelemetry();
    }
    const jfloat values[11] = {
        t.sampleRate,
        t.framesPerBurst,
        t.isAAudio,
        t.isExclusive,
        t.xRunCount,
        t.activeStep,
        t.peakLevel,
        t.compReductionDb,
        t.limiterReductionDb,
        t.isRunning,
        t.callbackCount,
    };
    env->SetFloatArrayRegion(out, 0, 11, values);
    return out;
}

JNIEXPORT jfloatArray JNICALL
Java_com_jamconnect_jam303_NativeJam303Engine_nativeGetScope(
    JNIEnv* env,
    jobject /*thiz*/,
    jlong handle) {
    const auto size = static_cast<jsize>(Jam303Dsp::kScopeSize);
    jfloatArray out = env->NewFloatArray(size);
    if (out == nullptr) return nullptr;
    auto* engine = fromHandle(handle);
    if (engine != nullptr) {
        float buf[Jam303Dsp::kScopeSize]{};
        engine->dsp().copyScope(buf, size);
        env->SetFloatArrayRegion(out, 0, size, buf);
    }
    return out;
}

} // extern "C"
