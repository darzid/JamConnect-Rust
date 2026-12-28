package com.jamconnect.jam303

import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import com.jamconnect.android.AndroidSessionPowerLocks
import com.jamconnect.android.JamSessionController

class MainActivity : ComponentActivity() {
    private lateinit var controller: Jam303Controller

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val jamController = JamSessionController(
            powerLocks = AndroidSessionPowerLocks(applicationContext),
            initialDisplayName = "Jam303Android",
            appType = Jam303Controller.APP_TYPE,
            appVersion = "0.1.0",
            supportedCc = Jam303AudioState.SUPPORTED_CC_SPECS,
            patternSchema = Jam303PatternCodec.SCHEMA_VERSION,
        )
        controller = Jam303Controller(
            jamController = jamController,
            engine = NativeJam303Engine(),
            presetRepo = SharedPrefsPresetRepository(applicationContext),
        )

        setContent {
            val ui by controller.state.collectAsState()
            LaunchedEffect(ui.keepScreenOn) {
                if (ui.keepScreenOn) {
                    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                } else {
                    window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                }
            }

            MaterialTheme(colorScheme = darkColorScheme()) {
                Jam303Screen(controller = controller)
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
