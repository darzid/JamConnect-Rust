#include "oboe_engine.h"

#include <jni.h>
#include <cstdint>

using jamconnect::oboe_testapp::OboeEngine;
using jamconnect::oboe_testapp::OboeTelemetry;

namespace {
inline OboeEngine* fromHandle(jlong handle) {
    return reinterpret_cast<OboeEngine*>(handle);
}
} // namespace

extern "C" {

JNIEXPORT jlong JNICALL
Java_com_jamconnect_oboe_NativeOboeEngine_nativeCreate(
    JNIEnv* /*env*/,
    jobject /*thiz*/) {
    return reinterpret_cast<jlong>(new OboeEngine());
}

JNIEXPORT void JNICALL
Java_com_jamconnect_oboe_NativeOboeEngine_nativeDestroy(
    JNIEnv* /*env*/,
    jobject /*thiz*/,
    jlong handle) {
    delete fromHandle(handle);
}

JNIEXPORT jboolean JNICALL
Java_com_jamconnect_oboe_NativeOboeEngine_nativeStart(
    JNIEnv* /*env*/,
    jobject /*thiz*/,
    jlong handle) {
    auto* engine = fromHandle(handle);
    if (engine == nullptr) {
        return JNI_FALSE;
    }
    return engine->start() ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT void JNICALL
Java_com_jamconnect_oboe_NativeOboeEngine_nativeStop(
    JNIEnv* /*env*/,
    jobject /*thiz*/,
    jlong handle) {
    auto* engine = fromHandle(handle);
    if (engine != nullptr) {
        engine->stop();
    }
}

JNIEXPORT void JNICALL
Java_com_jamconnect_oboe_NativeOboeEngine_nativeSetTransport(
    JNIEnv* /*env*/,
    jobject /*thiz*/,
    jlong handle,
    jboolean isPlaying,
    jdouble bpm,
    jdouble beat) {
    auto* engine = fromHandle(handle);
    if (engine != nullptr) {
        engine->setTransport(isPlaying == JNI_TRUE, bpm, beat);
    }
}

JNIEXPORT void JNICALL
Java_com_jamconnect_oboe_NativeOboeEngine_nativeSetParams(
    JNIEnv* /*env*/,
    jobject /*thiz*/,
    jlong handle,
    jfloat cutoffHz,
    jfloat resonance,
    jfloat decayMs,
    jint waveform,
    jfloat masterGain,
    jboolean metronome,
    jboolean pattern) {
    auto* engine = fromHandle(handle);
    if (engine != nullptr) {
        engine->setParams(
            cutoffHz,
            resonance,
            decayMs,
            waveform,
            masterGain,
            metronome == JNI_TRUE,
            pattern == JNI_TRUE);
    }
}

JNIEXPORT void JNICALL
Java_com_jamconnect_oboe_NativeOboeEngine_nativeSetStepMask(
    JNIEnv* /*env*/,
    jobject /*thiz*/,
    jlong handle,
    jint mask) {
    auto* engine = fromHandle(handle);
    if (engine != nullptr) {
        engine->setStepMask(static_cast<uint16_t>(mask & 0xFFFF));
    }
}

JNIEXPORT void JNICALL
Java_com_jamconnect_oboe_NativeOboeEngine_nativeTriggerNote(
    JNIEnv* /*env*/,
    jobject /*thiz*/,
    jlong handle,
    jint midiNote,
    jint velocity) {
    auto* engine = fromHandle(handle);
    if (engine != nullptr) {
        const auto note = static_cast<uint8_t>(midiNote < 0 ? 0 : (midiNote > 127 ? 127 : midiNote));
        const auto vel = static_cast<uint8_t>(velocity < 0 ? 0 : (velocity > 127 ? 127 : velocity));
        engine->triggerNote(note, vel);
    }
}

JNIEXPORT jfloatArray JNICALL
Java_com_jamconnect_oboe_NativeOboeEngine_nativeGetTelemetry(
    JNIEnv* env,
    jobject /*thiz*/,
    jlong handle) {
    jfloatArray out = env->NewFloatArray(9);
    if (out == nullptr) {
        return nullptr;
    }
    auto* engine = fromHandle(handle);
    OboeTelemetry tel{};
    if (engine != nullptr) {
        tel = engine->getTelemetry();
    }
    const jfloat values[9] = {
        tel.sampleRate,
        tel.framesPerBurst,
        tel.isAAudio,
        tel.isExclusive,
        tel.xRunCount,
        tel.activeStep,
        tel.peakLevel,
        tel.isRunning,
        tel.callbackCount,
    };
    env->SetFloatArrayRegion(out, 0, 9, values);
    return out;
}

} // extern "C"
