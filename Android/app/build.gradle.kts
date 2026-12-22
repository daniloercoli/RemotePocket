import java.net.URI

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val defaultServer = URI(providers.gradleProperty("remotePocketServerUrl")
    .getOrElse("https://app.remotepocket.ercoliconsulting.eu"))
require(defaultServer.scheme == "https" && defaultServer.host != null &&
    defaultServer.userInfo == null && defaultServer.path in listOf("", "/") &&
    defaultServer.query == null && defaultServer.fragment == null &&
    (defaultServer.port == -1 || defaultServer.port in 1..65535)) {
    "remotePocketServerUrl must be an HTTPS origin"
}

android {
    namespace = "com.ercoliconsulting.mydesk"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.ercoliconsulting.mydesk"
        minSdk = 26
        targetSdk = 35
        versionCode = 10
        versionName = "0.4.0"
        buildConfigField("String", "DEFAULT_SERVER_URL", "\"${defaultServer.toASCIIString().removeSuffix("/")}\"")

        testInstrumentationRunner = "android.test.InstrumentationTestRunner"
    }

    buildTypes {
        create("beta") {
            initWith(getByName("release"))
            applicationIdSuffix = ".beta"
            matchingFallbacks += "release"
            buildConfigField("String", "DEFAULT_SERVER_URL", "\"https://test.remotepocket.ercoliconsulting.eu\"")
        }
    }

    buildFeatures { buildConfig = true }
    sourceSets.getByName("test").resources.srcDir("../../protocol")

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("io.github.webrtc-sdk:android:150.7871.10")

    testImplementation("junit:junit:4.13.2")
    androidTestCompileOnly(files(
        "${android.sdkDirectory}/platforms/android-${android.compileSdk}/optional/android.test.base.jar",
        "${android.sdkDirectory}/platforms/android-${android.compileSdk}/optional/android.test.runner.jar",
    ))
}
