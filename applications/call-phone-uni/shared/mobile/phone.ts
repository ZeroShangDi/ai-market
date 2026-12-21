function error(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

export interface ObservedCallEvent {
  kind: "dialing" | "ended" | "unanswered";
  durationSeconds?: number;
  localRecordingAvailable?: boolean;
  recordingPath?: string;
  endedAt?: string;
}
type NativeModule = {
  callPhone?: (
    args: { number: string },
    callback: (result: any) => void,
  ) => void;
  registerListener?: (callback: (result: any) => void) => void;
  unRegisterListener?: (callback: (result: any) => void) => void;
  checkCallAutoRecorder?: (callback: (result: any) => void) => void;
  checkAllFilesPermission?: (callback: (result: any) => void) => void;
  toCallAutoRecorderPage?: (callback: (result: any) => void) => void;
  toAllFilesPermissionPage?: (callback: (result: any) => void) => void;
};

let nativeModule: NativeModule | undefined;
let nativeListener: ((result: any) => void) | undefined;
let activeDial: { number: string } | undefined;
let incomingCall = false;
const normalizeNumber = (value: string) => value.replace(/[^+0-9]/g, "");
const observers = new Set<(event: ObservedCallEvent) => void>();
function module(): NativeModule | undefined {
  // #ifdef APP-PLUS
  if (uni.getSystemInfoSync().platform === "android") {
    try {
      nativeModule ||= uni.requireNativePlugin(
        "leven-call-CallModule",
      ) as NativeModule;
    } catch {
      return undefined;
    }
  }
  // #endif
  return nativeModule;
}
function emit(event: ObservedCallEvent) {
  observers.forEach((fn) => fn(event));
}
function observeNativeEvent(result: any) {
  if (result?.code !== 0 || !result?.data) return;
  const data = result.data;
  if (data.status === 1) {
    incomingCall = true;
    return;
  }
  const reportedNumber = data.phoneNumber ? normalizeNumber(String(data.phoneNumber)) : "";
  if (data.isIncoming === true) incomingCall = true;
  if (incomingCall && (!reportedNumber || reportedNumber !== activeDial?.number || data.isIncoming === true)) {
    if (data.status === 3 || data.status === 4) incomingCall = false;
    return;
  }
  if (!activeDial?.number || (reportedNumber && reportedNumber !== activeDial.number)) return;

  if (data.status === 2) {
    emit({ kind: "dialing" });
  } else if (data.status === 3 || data.status === 5) {
    activeDial = undefined;
    const endedAt = new Date().toISOString();
    if (data.status === 5) {
      emit({ kind: "unanswered", endedAt });
      return;
    }
    emit({
      kind: "ended",
      endedAt,
      durationSeconds: Math.max(0, Math.floor((Number(data.duration) || 0) / 1000)),
      localRecordingAvailable: !!data.audioPath,
      recordingPath: typeof data.audioPath === "string" ? data.audioPath : undefined,
    });
  }
}

export function observePhone(fn: (event: ObservedCallEvent) => void) {
  const plugin = module();
  if (!plugin?.registerListener) {
    throw error("NATIVE_PLUGIN_UNAVAILABLE", "当前设备未安装 Android 通话监听插件");
  }
  observers.add(fn);
  if (!nativeListener) {
    const listener = (result: any) => {
      if (nativeListener === listener) observeNativeEvent(result);
    };
    nativeListener = listener;
    try {
      plugin.registerListener(listener);
    } catch {
      nativeListener = undefined;
      observers.delete(fn);
      throw error("PHONE_LISTENER_FAILED", "通话监听尚未就绪，请检查插件和权限");
    }
  }
  return () => {
    observers.delete(fn);
    if (!observers.size && nativeListener) {
      nativeListener = undefined;
      plugin.unRegisterListener?.(() => {});
    }
  };
}

export function dial(phoneNumber: string): Promise<void> {
  const plugin = module();
  if (!plugin?.callPhone)
    return Promise.reject(
      error(
        "NATIVE_PLUGIN_UNAVAILABLE",
        "当前设备未安装 Android 拨号插件，请使用含插件的自定义基座",
      ),
    );

  const dialOperation = { number: normalizeNumber(phoneNumber) };
  activeDial = dialOperation;
  incomingCall = false;
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      finish(error("DIAL_TIMEOUT", "拨号插件未回应，请检查本机实际通话状态"));
    }, 15000);
    function finish(failure?: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!failure) {
        resolve();
        return;
      }
      if (activeDial === dialOperation) activeDial = undefined;
      reject(failure);
    }
    const dialFailed = () => error("DIAL_FAILED", "拨号未能启动，请确认电话权限和设备状态");
    try {
      plugin.callPhone!({ number: phoneNumber }, (result) => {
        finish(result?.code === 0 ? undefined : dialFailed());
      });
    } catch {
      finish(dialFailed());
    }
  });
}
function nativeCheck(
  method: "checkCallAutoRecorder" | "checkAllFilesPermission",
): Promise<boolean | null> {
  const plugin = module();
  if (!plugin?.[method]) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(error("PERMISSION_TIMEOUT", "权限检查超时，请返回后重试")),
      8000,
    );
    try {
      plugin[method]!((result: any) => {
        clearTimeout(timer);
        if (result?.code !== 0)
          reject(
            error("PERMISSION_CHECK_FAILED", "权限检查失败，请检查系统设置"),
          );
        else {
          const value = result.data?.isOpen ?? result.data?.status;
          resolve(value === true || value === 1 || value === "true" || value === "1" ? true
            : value === false || value === 0 || value === "false" || value === "0" ? false : null);
        }
      });
    } catch {
      clearTimeout(timer);
      reject(error("PERMISSION_CHECK_FAILED", "无法读取权限，请重试"));
    }
  });
}
function openSettings(
  method: "toCallAutoRecorderPage" | "toAllFilesPermissionPage",
) {
  const plugin = module();
  if (!plugin?.[method])
    throw error("NATIVE_PLUGIN_UNAVAILABLE", "当前平台不支持此设置入口");
  try {
    plugin[method]!((result: any) => {
      if (result?.code && result.code !== 0)
        uni.showToast({ title: "打开系统设置失败，请手工检查", icon: "none" });
    });
  } catch {
    throw error("SETTINGS_FAILED", "打开系统设置失败，请手工检查");
  }
}

export const phoneCapability = {
  available: () => !!module()?.callPhone,
  observe: observePhone,
  dial,
  recordingConfigured: () => nativeCheck("checkCallAutoRecorder"),
  filePermission: () => nativeCheck("checkAllFilesPermission"),
  openRecordingSettings: () => openSettings("toCallAutoRecorderPage"),
  openFilePermissionSettings: () => openSettings("toAllFilesPermissionPage"),
  async openWeChat() {
    // #ifdef APP-PLUS
    try {
      const app = plus.runtime.isApplicationExist({
        pname: "com.tencent.mm",
        action: "weixin://",
      });
      if (!app) return false;
      plus.runtime.openURL("weixin://");
      return true;
    } catch {
      return false;
    }
    // #endif
    return false;
  },
};
