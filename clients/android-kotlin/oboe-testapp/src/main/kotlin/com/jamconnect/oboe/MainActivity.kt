package com.jamconnect.oboe

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import com.jamconnect.android.AndroidSessionPowerLocks
import com.jamconnect.android.JamSessionController

class MainActivity : ComponentActivity() {
    private lateinit var controller: OboeTestController

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val jamController = JamSessionController(
            powerLocks = AndroidSessionPowerLocks(applicationContext),
            initialDisplayName = "OboeAndroid",
            appType = OboeTestController.APP_TYPE,
            appVersion = "0.1.0",
            supportedCc = OboeTestController.SUPPORTED_CC,
        )
        controller = OboeTestController(
            jamController = jamController,
            engine = NativeOboeEngine(),
        )

        setContent {
            MaterialTheme(colorScheme = darkColorScheme()) {
                OboeTestScreen(controller = controller)
            }
        }
    }

    override fun onResume() {
        super.onResume()
        controller.startAudio()
    }

    override fun onPause() {
        controller.stopAudio()
        super.onPause()
    }

    override fun onDestroy() {
        controller.close()
        super.onDestroy()
    }
}
