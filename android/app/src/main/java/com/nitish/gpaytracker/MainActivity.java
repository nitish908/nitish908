package com.nitish.gpaytracker;

import android.content.Intent;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(SmsReaderPlugin.class);
        super.onCreate(savedInstanceState);
        captureShared(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        captureShared(intent);
        if (getBridge() != null) getBridge().triggerWindowJSEvent("gpaysharedtext");
    }

    /** "Share" from an SMS app -> GPay Tracker: stash the text for the web UI to pick up. */
    private void captureShared(Intent intent) {
        if (intent == null || !Intent.ACTION_SEND.equals(intent.getAction())) return;
        String t = intent.getStringExtra(Intent.EXTRA_TEXT);
        if (t != null && !t.isEmpty()) SmsReaderPlugin.pendingShared = t;
    }
}
