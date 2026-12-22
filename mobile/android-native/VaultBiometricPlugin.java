package com.saint.hiddenassistant;

import android.Manifest;
import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import androidx.annotation.NonNull;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import androidx.fragment.app.FragmentActivity;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.concurrent.Executor;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

@CapacitorPlugin(
    name = "VaultBiometric",
    permissions = {
        @Permission(alias = "camera", strings = { Manifest.permission.CAMERA })
    }
)
public class VaultBiometricPlugin extends Plugin {

    private static final String ANDROID_KEYSTORE = "AndroidKeyStore";
    private static final String KEY_ALIAS = "ha_vault_bio_aes_v1";
    private static final String PREFS_NAME = "ha_vault_bio_store";
    private static final String PREF_IV = "wrapped_iv";
    private static final String PREF_CT = "wrapped_ct";
    private static final int AUTHENTICATORS =
        BiometricManager.Authenticators.BIOMETRIC_STRONG | BiometricManager.Authenticators.BIOMETRIC_WEAK;

    @PluginMethod
    public void getCapabilities(PluginCall call) {
        try {
            Context ctx = getContext();
            BiometricManager bm = BiometricManager.from(ctx);
            int status = bm.canAuthenticate(AUTHENTICATORS);
            String bioState;
            boolean bioAvailable = false;
            if (status == BiometricManager.BIOMETRIC_SUCCESS) {
                bioAvailable = true;
                bioState = "available";
            } else if (status == BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED) {
                bioState = "none_enrolled";
            } else if (status == BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE) {
                bioState = "no_hardware";
            } else if (status == BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE) {
                bioState = "hw_unavailable";
            } else {
                bioState = "unavailable";
            }

            SharedPreferences prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            boolean hasSecret =
                prefs.contains(PREF_IV) &&
                prefs.contains(PREF_CT) &&
                !prefs.getString(PREF_CT, "").isEmpty();
            boolean camGranted = getPermissionState("camera") == PermissionState.GRANTED;

            JSObject ret = new JSObject();
            ret.put("biometricAvailable", bioAvailable);
            ret.put("biometricStatus", bioState);
            ret.put("hasProtectedSecret", hasSecret);
            ret.put("cameraGranted", camGranted);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Capabilities check failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void requestCameraPermission(PluginCall call) {
        if (getPermissionState("camera") == PermissionState.GRANTED) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            call.resolve(ret);
            return;
        }
        requestPermissionForAlias("camera", call, "cameraPermissionCallback");
    }

    @PermissionCallback
    private void cameraPermissionCallback(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("granted", getPermissionState("camera") == PermissionState.GRANTED);
        call.resolve(ret);
    }

    @PluginMethod
    public void saveProtectedSecret(PluginCall call) {
        String secret = call.getString("secret", "");
        if (secret == null || secret.isEmpty()) {
            call.reject("Secret is empty");
            return;
        }
        try {
            SecretKey key = getOrCreateKey();
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, key);
            byte[] iv = cipher.getIV();
            byte[] ct = cipher.doFinal(secret.getBytes(StandardCharsets.UTF_8));

            SharedPreferences prefs = getContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            prefs
                .edit()
                .putString(PREF_IV, Base64.encodeToString(iv, Base64.NO_WRAP))
                .putString(PREF_CT, Base64.encodeToString(ct, Base64.NO_WRAP))
                .apply();

            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Failed to protect secret: " + e.getMessage());
        }
    }

    @PluginMethod
    public void clearProtectedSecret(PluginCall call) {
        try {
            SharedPreferences prefs = getContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            prefs.edit().remove(PREF_IV).remove(PREF_CT).apply();
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Failed to clear secret: " + e.getMessage());
        }
    }

    @PluginMethod
    public void getFaceProtectedSecret(PluginCall call) {
        try {
            String secret = readAndDecryptSecret();
            JSObject ret = new JSObject();
            if (secret == null) {
                ret.put("ok", false);
                ret.put("error", "本机尚未绑定快捷解锁密钥");
            } else {
                ret.put("ok", true);
                ret.put("secret", secret);
            }
            call.resolve(ret);
        } catch (Exception e) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", "密钥读取失败：" + e.getMessage());
            call.resolve(ret);
        }
    }

    @PluginMethod
    public void authenticateFingerprint(PluginCall call) {
        final String title = call.getString("title", "指纹验证");
        final String subtitle = call.getString("subtitle", "验证指纹以解锁加密密码本");
        final String negativeText = call.getString("negativeText", "改用主密码");
        final boolean verifyOnly = Boolean.TRUE.equals(call.getBoolean("verifyOnly", false));

        FragmentActivity activity = getActivity();
        if (activity == null) {
            call.reject("Activity unavailable");
            return;
        }

        BiometricManager bm = BiometricManager.from(getContext());
        int can = bm.canAuthenticate(AUTHENTICATORS);
        if (can != BiometricManager.BIOMETRIC_SUCCESS) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", can == BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED
                ? "系统尚未录入指纹，请先在手机「设置 → 指纹与密码」中录入指纹"
                : "当前设备不支持系统指纹/生物识别");
            call.resolve(ret);
            return;
        }

        activity.runOnUiThread(() -> {
            try {
                Executor executor = ContextCompat.getMainExecutor(getContext());
                BiometricPrompt prompt = new BiometricPrompt(
                    activity,
                    executor,
                    new BiometricPrompt.AuthenticationCallback() {
                        @Override
                        public void onAuthenticationSucceeded(@NonNull BiometricPrompt.AuthenticationResult result) {
                            super.onAuthenticationSucceeded(result);
                            JSObject ret = new JSObject();
                            if (verifyOnly) {
                                ret.put("ok", true);
                                ret.put("verified", true);
                                call.resolve(ret);
                                return;
                            }
                            try {
                                String secret = readAndDecryptSecret();
                                if (secret == null) {
                                    ret.put("ok", false);
                                    ret.put("error", "快捷解锁密钥已失效，请用主密码解锁后重新开启");
                                } else {
                                    ret.put("ok", true);
                                    ret.put("verified", true);
                                    ret.put("secret", secret);
                                }
                                call.resolve(ret);
                            } catch (Exception e) {
                                ret.put("ok", false);
                                ret.put("error", "解密本机授权密钥失败：" + e.getMessage());
                                call.resolve(ret);
                            }
                        }

                        @Override
                        public void onAuthenticationError(int errorCode, @NonNull CharSequence errString) {
                            super.onAuthenticationError(errorCode, errString);
                            boolean canceled =
                                errorCode == BiometricPrompt.ERROR_NEGATIVE_BUTTON ||
                                errorCode == BiometricPrompt.ERROR_USER_CANCELED ||
                                errorCode == BiometricPrompt.ERROR_CANCELED;
                            JSObject ret = new JSObject();
                            ret.put("ok", false);
                            ret.put("canceled", canceled);
                            ret.put("errorCode", errorCode);
                            ret.put("error", errString != null ? errString.toString() : "验证已取消");
                            call.resolve(ret);
                        }

                        @Override
                        public void onAuthenticationFailed() {
                            super.onAuthenticationFailed();
                            // 系统弹窗会自动提示「再试一次」，不提前结束 call
                        }
                    }
                );

                BiometricPrompt.PromptInfo info = new BiometricPrompt.PromptInfo.Builder()
                    .setTitle(title)
                    .setSubtitle(subtitle)
                    .setAllowedAuthenticators(AUTHENTICATORS)
                    .setNegativeButtonText(negativeText)
                    .build();

                prompt.authenticate(info);
            } catch (Exception e) {
                call.reject("BiometricPrompt error: " + e.getMessage());
            }
        });
    }

    private SecretKey getOrCreateKey() throws Exception {
        KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
        ks.load(null);
        if (ks.containsAlias(KEY_ALIAS)) {
            KeyStore.Entry entry = ks.getEntry(KEY_ALIAS, null);
            if (entry instanceof KeyStore.SecretKeyEntry) {
                return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
            }
        }
        KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE);
        KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build();
        kg.init(spec);
        return kg.generateKey();
    }

    private String readAndDecryptSecret() throws Exception {
        SharedPreferences prefs = getContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String ivB64 = prefs.getString(PREF_IV, "");
        String ctB64 = prefs.getString(PREF_CT, "");
        if (ivB64 == null || ivB64.isEmpty() || ctB64 == null || ctB64.isEmpty()) {
            return null;
        }
        byte[] iv = Base64.decode(ivB64, Base64.NO_WRAP);
        byte[] ct = Base64.decode(ctB64, Base64.NO_WRAP);
        SecretKey key = getOrCreateKey();
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, iv));
        byte[] plain = cipher.doFinal(ct);
        return new String(plain, StandardCharsets.UTF_8);
    }
}
