'use strict';

/**
 * 配置 Capacitor 生成的 Android 工程：
 *   1. 复制应用图标到各 mipmap 目录
 *   2. 写入自研 AppUpdaterPlugin.java，并在 MainActivity 注册
 *   3. 配置 FileProvider 路径与权限（INTERNET / REQUEST_INSTALL_PACKAGES）
 *   4. 按 mobile/package.json 写入递增 versionCode 与 versionName
 *   5. 如有正式签名密钥（ANDROID_KEYSTORE_PASSWORD 等环境变量 + release.keystore），
 *      在 android/app/build.gradle 注入 release 签名配置，实现永久直接覆盖更新。
 */

const fs = require('fs');
const path = require('path');

function computeVersionCode(version) {
  const m = String(version || '')
    .trim()
    .replace(/^v/i, '')
    .match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return 1;
  return (Number(m[1]) || 0) * 10000 + (Number(m[2]) || 0) * 100 + (Number(m[3]) || 0);
}

function configureAndroid(mobileDir = path.join(__dirname, '..')) {
  const pkg = JSON.parse(fs.readFileSync(path.join(mobileDir, 'package.json'), 'utf8'));
  const cap = JSON.parse(fs.readFileSync(path.join(mobileDir, 'capacitor.config.json'), 'utf8'));
  const versionName = String(pkg.version || '1.0.0').trim();
  const versionCode = computeVersionCode(versionName);
  const appId = String(cap.appId || 'com.saint.hiddenassistant').trim();

  const androidDir = path.join(mobileDir, 'android');
  const appDir = path.join(androidDir, 'app');
  const mainDir = path.join(appDir, 'src', 'main');
  const resDir = path.join(mainDir, 'res');
  const iconSrc = path.join(mobileDir, 'www', 'icon.png');

  // 1. 图标
  if (fs.existsSync(iconSrc) && fs.existsSync(resDir)) {
    for (const d of fs.readdirSync(resDir)) {
      if (!d.startsWith('mipmap-')) continue;
      const targetDir = path.join(resDir, d);
      for (const name of ['ic_launcher.png', 'ic_launcher_round.png', 'ic_launcher_foreground.png']) {
        const p = path.join(targetDir, name);
        if (fs.existsSync(p)) fs.copyFileSync(iconSrc, p);
      }
    }
  }

  // 2. Native AppUpdaterPlugin + VaultBiometricPlugin + MainActivity 注册
  const javaPkgDir = path.join(mainDir, 'java', ...appId.split('.'));
  fs.mkdirSync(javaPkgDir, { recursive: true });
  for (const javaName of ['AppUpdaterPlugin.java', 'VaultBiometricPlugin.java']) {
    const src = path.join(mobileDir, 'android-native', javaName);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(javaPkgDir, javaName));
    }
  }
  const mainActivityPath = path.join(javaPkgDir, 'MainActivity.java');
  fs.writeFileSync(
    mainActivityPath,
    `package ${appId};\n\nimport android.os.Bundle;\nimport com.getcapacitor.BridgeActivity;\n\npublic class MainActivity extends BridgeActivity {\n    @Override\n    public void onCreate(Bundle savedInstanceState) {\n        registerPlugin(AppUpdaterPlugin.class);\n        registerPlugin(VaultBiometricPlugin.class);\n        super.onCreate(savedInstanceState);\n    }\n}\n`,
    'utf8'
  );

  // 3. FileProvider 路径
  const xmlDir = path.join(resDir, 'xml');
  fs.mkdirSync(xmlDir, { recursive: true });
  const filePathsSrc = path.join(mobileDir, 'android-native', 'file_paths.xml');
  if (fs.existsSync(filePathsSrc)) {
    fs.copyFileSync(filePathsSrc, path.join(xmlDir, 'file_paths.xml'));
  }

  // 4. AndroidManifest.xml 权限（联网、覆盖安装、摄像头人脸识别、指纹生物识别）
  const manifestPath = path.join(mainDir, 'AndroidManifest.xml');
  if (fs.existsSync(manifestPath)) {
    let xml = fs.readFileSync(manifestPath, 'utf8');
    const neededPerms = [
      'android.permission.INTERNET',
      'android.permission.REQUEST_INSTALL_PACKAGES',
      'android.permission.CAMERA',
      'android.permission.USE_BIOMETRIC',
      'android.permission.USE_FINGERPRINT',
    ];
    for (const perm of neededPerms) {
      if (!xml.includes(perm)) {
        xml = xml.replace('<application', `<uses-permission android:name="${perm}" />\n    <application`);
      }
    }
    if (!xml.includes('android.hardware.camera.front')) {
      xml = xml.replace(
        '<application',
        '<uses-feature android:name="android.hardware.camera.front" android:required="false" />\n    <application'
      );
    }
    fs.writeFileSync(manifestPath, xml, 'utf8');
  }

  // 5. build.gradle：versionCode / versionName + androidx.biometric + release 签名配置
  const gradlePath = path.join(appDir, 'build.gradle');
  let signedRelease = false;
  if (fs.existsSync(gradlePath)) {
    let gradle = fs.readFileSync(gradlePath, 'utf8');
    gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${versionCode}`);
    gradle = gradle.replace(/versionName\s+"[^"]*"/, `versionName "${versionName}"`);

    if (!gradle.includes('androidx.biometric:biometric')) {
      gradle = gradle.replace(
        /(\bdependencies\s*\{)/,
        '$1\n    implementation "androidx.biometric:biometric:1.1.0"'
      );
    }

    const keystorePath = path.join(appDir, 'release.keystore');
    const hasReleaseSigning =
      fs.existsSync(keystorePath) &&
      Boolean(process.env.ANDROID_KEYSTORE_PASSWORD) &&
      Boolean(process.env.ANDROID_KEY_ALIAS) &&
      Boolean(process.env.ANDROID_KEY_PASSWORD);

    if (hasReleaseSigning && !gradle.includes('signingConfigs {')) {
      const signingBlock = `    signingConfigs {\n        release {\n            storeFile file("release.keystore")\n            storeType "PKCS12"\n            storePassword System.getenv("ANDROID_KEYSTORE_PASSWORD")\n            keyAlias System.getenv("ANDROID_KEY_ALIAS")\n            keyPassword System.getenv("ANDROID_KEY_PASSWORD")\n        }\n    }\n    buildTypes {`;
      gradle = gradle.replace(/\bbuildTypes\s*\{/, signingBlock);
      gradle = gradle.replace(
        /(buildTypes\s*\{[\s\S]*?\brelease\s*\{)/,
        '$1\n            signingConfig signingConfigs.release'
      );
      signedRelease = true;
    }
    fs.writeFileSync(gradlePath, gradle, 'utf8');
  }

  return { appId, versionName, versionCode, signedRelease };
}

if (require.main === module) {
  const info = configureAndroid();
  console.log('[configure-android]', JSON.stringify(info));
}

module.exports = { computeVersionCode, configureAndroid };
