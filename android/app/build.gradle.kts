import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// The app is a WebView showing the pages of the PersonalTube server on the VPS (https://yt.russelldwhite.com, behind
// Cloudflare Access), plus a native video player (NewPipeExtractor finds the streams, Media3 plays them; see
// NativePlayer.kt), native downloads, and an offline screen that plays them. Changes to the server or the pages
// reach the phone with the next deploy, without a new build.

// Commit count of HEAD (CI checks out full history, so local and CI builds agree); 1 outside git. In CI a failure
// stops the build: a release numbered 1 would be published and would then stand in the way of every later one.
val gitCommitCount: Int = runCatching {
    providers.exec { commandLine("git", "rev-list", "--count", "HEAD") }
        .standardOutput.asText.get().trim().toInt()
}.getOrElse { if (System.getenv("CI") != null) throw GradleException("git rev-list failed in CI; refusing to build version 1", it) else 1 }

// Each language profile of the server (i18n/<lang>.json, served at /<lang>/) is its own app, a build flavor locked to that
// profile, so the phone (and Bulwark) count the time in each apart: "en" is the default profile at / and keeps the
// original appId, and every language here gets one with the appId suffix ".<lang>". A link to another profile's pages
// opens that profile's app (MainActivity). A new language needs its flavor's res/ (src/<lang>/res: name, icon colour)
// and its two appIds in AndroidManifest.xml's <queries>.
val appId = "dev.russell.personaltube"  // fixed: tooling outside this repository (Bulwark rules) refers to the app by this name
val languages = listOf("ja")

android {
    namespace = "dev.russell.personaltube"
    compileSdk = 35

    defaultConfig {
        applicationId = appId
        minSdk = 30
        targetSdk = 34
        // Every push to main that changes the app publishes a release (.github/workflows/android.yml), so the version
        // tracks the commit count. Bump the base versionName by hand for notable changes.
        versionCode = gitCommitCount
        versionName = "2.2.$gitCommitCount"
        ndk { abiFilters += listOf("arm64-v8a", "x86_64") }
        buildConfigField("String", "APP_ID", "\"$appId\"")
        buildConfigField("String", "LANGUAGES", "\"${languages.joinToString(",")}\"")
    }

    flavorDimensions += "profile"
    productFlavors {
        create("en") {
            dimension = "profile"
            buildConfigField("String", "PROFILE", "\"\"")
        }
        languages.forEach { lang ->
            create(lang) {
                dimension = "profile"
                applicationIdSuffix = ".$lang"
                buildConfigField("String", "PROFILE", "\"/$lang\"")
            }
        }
    }

    // Release signing: gitignored keystore.properties (storeFile, storePassword, keyAlias, keyPassword), written by CI
    // from the repo secrets. Absent => the release APK is signed with this machine's debug key.
    val keystoreProps = rootProject.file("keystore.properties")
        .takeIf { it.exists() }
        ?.let { f -> Properties().apply { f.inputStream().use { load(it) } } }
    signingConfigs {
        if (keystoreProps != null) {
            create("release") {
                storeFile = file(keystoreProps.getProperty("storeFile"))
                storePassword = keystoreProps.getProperty("storePassword")
                keyAlias = keystoreProps.getProperty("keyAlias")
                keyPassword = keystoreProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".debug"  // installs next to the released app, with its own data
            // the laptop's dev server (pixi run start), as the emulator sees it; `--es server <url>` at launch overrides
            buildConfigField("String", "SERVER", "\"http://10.0.2.2:8780\"")
        }
        release {
            buildConfigField("String", "SERVER", "\"https://yt.russelldwhite.com\"")
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
        isCoreLibraryDesugaringEnabled = true  // NewPipeExtractor uses java.nio.file, which Android has only from API 33
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures { buildConfig = true }
    packaging { resources { excludes += listOf("META-INF/DEPENDENCIES", "META-INF/*.kotlin_module") } }
}

dependencies {
    // 1.9 is the newest Media3 that builds against compileSdk 35
    val media3 = "1.9.4"
    implementation("androidx.media3:media3-exoplayer:$media3")
    implementation("androidx.media3:media3-exoplayer-dash:$media3")
    implementation("androidx.media3:media3-ui:$media3")
    implementation("androidx.media3:media3-session:$media3")
    implementation("com.github.TeamNewPipe:NewPipeExtractor:v0.27.1")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    coreLibraryDesugaring("com.android.tools:desugar_jdk_libs_nio:2.1.5")
}
