package com.nitish.gpaytracker;

import android.Manifest;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.Settings;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * Reads inbox SMS on-device so the web UI can parse bank UPI alerts.
 * Nothing is sent anywhere: the messages go straight to the app's own WebView.
 */
@CapacitorPlugin(
    name = "SmsReader",
    permissions = { @Permission(alias = "sms", strings = { Manifest.permission.READ_SMS }) }
)
public class SmsReaderPlugin extends Plugin {

    /** Text shared into the app from another app (e.g. an SMS) and not yet picked up by the UI. */
    public static volatile String pendingShared = null;

    @PluginMethod
    public void getSharedText(PluginCall call) {
        JSObject r = new JSObject();
        r.put("text", pendingShared == null ? "" : pendingShared);
        pendingShared = null;
        call.resolve(r);
    }

    /** Opens this app's page in Android Settings (where SMS permission / "Allow restricted settings" live). */
    @PluginMethod
    public void openSettings(PluginCall call) {
        Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", getContext().getPackageName(), null));
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(i);
        call.resolve();
    }

    @PluginMethod
    public void read(PluginCall call) {
        if (getPermissionState("sms") != PermissionState.GRANTED) {
            requestPermissionForAlias("sms", call, "smsPermissionResult");
            return;
        }
        doRead(call);
    }

    @PermissionCallback
    private void smsPermissionResult(PluginCall call) {
        if (getPermissionState("sms") == PermissionState.GRANTED) {
            doRead(call);
        } else {
            call.reject("SMS permission denied", "DENIED");
        }
    }

    private void doRead(PluginCall call) {
        long since = call.getLong("since", 0L);
        int limit = call.getInt("limit", 3000);
        JSArray out = new JSArray();
        // No LIMIT in the sort order: newer Android versions reject it. Stop manually instead.
        try (Cursor c = getContext().getContentResolver().query(
            Uri.parse("content://sms/inbox"),
            new String[] { "_id", "address", "body", "date" },
            "date > ?",
            new String[] { String.valueOf(since) },
            "date DESC"
        )) {
            if (c != null) {
                while (c.moveToNext() && out.length() < limit) {
                    JSObject o = new JSObject();
                    o.put("id", c.getString(0));
                    o.put("address", c.getString(1));
                    o.put("body", c.getString(2));
                    o.put("date", c.getLong(3));
                    out.put(o);
                }
            }
        } catch (Exception e) {
            call.reject("Could not read messages: " + e.getMessage());
            return;
        }
        JSObject res = new JSObject();
        res.put("messages", out);
        call.resolve(res);
    }
}
