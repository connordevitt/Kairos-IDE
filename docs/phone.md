# Use Kairos on your phone

The phone app shows the tasks and agents on your Mac. You can read what agents are doing, answer them and start new ones. Nothing runs on the phone itself, so the Mac must be on, awake and connected.

| Option | Phone | What it takes | State |
|---|---|---|---|
| [Web app](#web-app-iphone-and-android) | iPhone, Android | A browser and Tailscale | Alpha. Untested on Android |
| [Native app](#native-iphone-app) | iPhone | A Mac with Xcode, and a cable | Alpha. Used on one iPhone |

There is no native Android app yet, and nothing is in the App Store or Google Play.

## Set up the Mac once

1. Install [Tailscale](https://tailscale.com/download) on the Mac and on the phone. Sign in to the **same account** on both.
2. In Kairos, click **Remote off** at the bottom of the sidebar and turn on remote access.
3. Work through the setup checklist on that page until every line passes. It links to the Tailscale settings you need, MagicDNS and HTTPS certificates.

Kairos is then reachable from your own Tailscale devices, not from the public internet. Each phone still has to be paired.

## Web app (iPhone and Android)

1. On the Mac, open the same page and choose **Pair a device**. Pick what the phone may do, then choose **Show code**.
2. Ignore the QR code: it opens the native iPhone app. Use the address under **Pair in Safari instead**, which looks like `https://your-mac.your-tailnet.ts.net:8443/pair`. It works in any browser.
3. On the phone, open that address and add it to the Home Screen:
   - **Android:** in Chrome, open the ⋮ menu and choose **Add to Home screen** or **Install app**.
   - **iPhone:** in Safari, tap Share, then **Add to Home Screen**.
4. Open Kairos **from its new icon**, type the code shown on the Mac, and choose **Pair this device**.

Pair from the icon, not the browser tab: on an iPhone the two do not share their data. A code works once and lasts 10 minutes. **Pair a device** makes a new one.

## Native iPhone app

You build the app on your Mac and install it on your own phone, which needs iOS 17 or later.

**Prepare the Mac once**

1. Install Xcode from the App Store, in a version that supports your phone's iOS. Open it, accept the licence, and add your Apple Account under **Settings › Accounts**. A free account works.
2. Get the code and its packages, as in the [install guide](install.md#install).
3. Install the iPhone build tools. These commands need [Homebrew](https://brew.sh), and the iOS platform is about 8 GB:
   ```sh
   xcodebuild -downloadPlatform iOS
   brew install rustup xcodegen cocoapods
   RUSTUP_HOME=~/Library/Caches/kairos/ios-toolchain/rustup CARGO_HOME=~/Library/Caches/kairos/ios-toolchain/cargo \
     /opt/homebrew/opt/rustup/bin/rustup toolchain install 1.99.1 --profile minimal \
     --target aarch64-apple-ios --target aarch64-apple-ios-sim
   ```
4. Choose your own app ID, such as `com.yourname.kairos`, because Apple ties each ID to one developer account. This step is untested. Set the ID in three places:
   - `apps/desktop/src-tauri/tauri.ios.conf.json`: add `"identifier": "com.yourname.kairos",` below the `$schema` line.
   - `apps/desktop/scripts/ios-install.mjs` and `apps/desktop/scripts/ios-renew.mjs`: change `BUNDLE_ID`.

**Build and install**

1. Connect the phone by cable, unlock it and tap **Trust**. Turn on **Settings › Privacy & Security › Developer Mode**, which restarts the phone.
2. Keep the phone unlocked and run:
   ```sh
   pnpm --filter @kairos/desktop run ios:build
   pnpm --filter @kairos/desktop run ios:install
   ```
3. On the phone, open **Settings › General › VPN & Device Management** and trust your developer account.
4. On the Mac, choose **Pair a device**, then scan the QR code with the iPhone's camera.

**Renew it every 7 days.** With a free Apple account, the app stops opening after 7 days and iOS calls it "no longer available". Your pairing is kept. Renew it without rebuilding:

```sh
pnpm --filter @kairos/desktop run ios:renew --force
```

To have your Mac renew it automatically, run `pnpm --filter @kairos/desktop run ios:renew --install-agent` once. A paid Apple Developer membership avoids the 7-day limit. More detail is in the [developer guide](developer-guide.md#mobile-parity).

## Change the phone's settings from your Mac

1. On the Mac, open **Settings**. The menu beside the title says **This Mac**. Choose your phone in it.
2. Change line breaks, text size, the terminal renderer, or the phone's theme. A connected phone changes at once.
3. If the phone is away, the page says so and lists what is waiting. It applies when the phone next connects. If you changed the same setting on the phone in the meantime, the later change wins.

Theme and colors are the phone's own only while **Separate theme** is on. Everything else in the phone's Settings, such as permissions and notifications, is the Mac's: change it on either one. If the page says to update the app, install the current version on the phone.

## Remove a phone

On the Mac, open the remote access page and choose **Revoke** next to the device. Do this straight away if you lose the phone. Its saved settings are deleted too.

## Problems

| You see | Try |
|---|---|
| The address does not open | Check that Tailscale is connected on the phone, the Mac is awake, and the setup checklist passes |
| "Code expired" | Choose **New code** on the Mac |
| The QR code does nothing | The native app is not installed. Use the [web app](#web-app-iphone-and-android) steps |
| `No Accounts` during the iPhone build | Sign in to your Apple Account in Xcode again |
| `Your team has no devices` | Connect and unlock the phone, then run `pnpm --filter @kairos/desktop run ios:renew --profile-only` |
| "No longer available" on the iPhone | Renew the app, as above |
| A Copilot, Codex or Kimi agent shows only its current screen | These CLIs keep no scrollback. In the native app, tap **Show earlier output** above the agent's text. It takes the keyboard from the Mac, as sending a message does |
