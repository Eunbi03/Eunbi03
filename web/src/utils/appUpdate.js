// 네이티브 앱(안드로이드/아이폰) '권장 업데이트' 판단 유틸.
//  - 웹(브라우저)에서는 체크하지 않는다(업데이트할 앱이 없으므로).
//  - 설치된 앱 버전(build = Android versionCode / iOS CFBundleVersion)을 읽어
//    서버가 알려준 최신 버전보다 낮으면 권장 업데이트 대상으로 본다.
import { Capacitor } from "@capacitor/core";

// 설치된 네이티브 앱 버전 읽기. 웹이거나 읽기 실패 시 null.
export async function getNativeAppVersion() {
  const platform = Capacitor.getPlatform();
  if (platform !== "android" && platform !== "ios") return null;
  try {
    const { App } = await import("@capacitor/app");
    const info = await App.getInfo();
    const build = parseInt(info.build, 10);
    return { platform, build: Number.isNaN(build) ? null : build, version: info.version };
  } catch {
    return null;
  }
}

// 플랫폼별 스토어로 이동. 안드로이드=갤럭시 스토어, 아이폰=TestFlight.
export function openStore(info, platform) {
  const url = platform === "ios" ? info.iosUrl : info.androidUrl;
  if (!url) return;
  try {
    window.open(url, "_system");
  } catch {
    try { window.location.href = url; } catch { /* 무시 */ }
  }
}
