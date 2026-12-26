# Keep JNA classes used by UniFFI Kotlin bindings
-keep class com.sun.jna.** { *; }
-keepclassmembers class * extends com.sun.jna.** { *; }
-dontwarn com.sun.jna.**

# Keep generated UniFFI bindings and native callback bridges
-keep class com.jamconnect.uniffi.** { *; }
-keepclassmembers class com.jamconnect.uniffi.** { *; }
