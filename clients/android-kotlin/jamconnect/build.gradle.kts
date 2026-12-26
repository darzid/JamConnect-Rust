plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

val generatedJniLibsDir = layout.buildDirectory.dir("generated/jniLibs")
val generatedUniffiDir = layout.buildDirectory.dir("generated/uniffi")
val skipRustBuild = (project.findProperty("skipRustBuild") as String?)?.toBoolean() == true

val buildRustUniFFI = tasks.register<Exec>("buildRustUniFFI") {
    group = "build"
    description = "Compiles jamconnector-bindings-uniffi for arm64-v8a, armeabi-v7a, x86_64 and generates Kotlin bindings."

    val scriptFile = rootProject.projectDir.resolve("../../scripts/build-android-uniffi.sh")
    val jniOut = generatedJniLibsDir.get().asFile
    val ktOut = generatedUniffiDir.get().asFile

    onlyIf {
        if (!skipRustBuild) {
            true
        } else {
            val expectedSo = jniOut.resolve("arm64-v8a/libjamconnector_bindings_uniffi.so")
            val expectedKt = ktOut.resolve("com/jamconnect/uniffi/jamconnector_bindings_uniffi.kt")
            !(expectedSo.exists() && expectedKt.exists())
        }
    }

    commandLine("bash", scriptFile.absolutePath, jniOut.absolutePath, ktOut.absolutePath)
}

android {
    namespace = "com.jamconnect.android"
    compileSdk = 35

    defaultConfig {
        minSdk = 24
        consumerProguardFiles("consumer-rules.pro")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        compose = true
    }

    sourceSets {
        getByName("main") {
            java.srcDir(generatedUniffiDir)
            jniLibs.srcDir(generatedJniLibsDir)
        }
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

tasks.named("preBuild").configure {
    dependsOn(buildRustUniFFI)
}

dependencies {
    implementation("net.java.dev.jna:jna:5.15.0@aar")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")

    implementation(platform("androidx.compose:compose-bom:2024.10.01"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.ui:ui-tooling-preview")

    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.6")

    implementation("androidx.camera:camera-core:1.4.0")
    implementation("androidx.camera:camera-camera2:1.4.0")
    implementation("androidx.camera:camera-lifecycle:1.4.0")
    implementation("androidx.camera:camera-view:1.4.0")

    implementation("com.google.zxing:core:3.5.3")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.9.0")
    testImplementation("net.java.dev.jna:jna:5.15.0")
}
