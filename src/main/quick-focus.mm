#import <AppKit/AppKit.h>
#include <napi.h>

// A nonactivating panel can own keyboard focus while another app is frontmost.
// A mouse click can also activate Munni itself (electron/electron#53889).
static Napi::Value track(const Napi::CallbackInfo& info) {
  NSWorkspace *workspace = NSWorkspace.sharedWorkspace;
  NSRunningApplication *munni = NSRunningApplication.currentApplication;
  __block NSRunningApplication *previous = workspace.frontmostApplication;
  // The user can switch apps while the floating panel stays open.
  id observer = [workspace.notificationCenter
      addObserverForName:NSWorkspaceDidActivateApplicationNotification
                  object:nil queue:nil usingBlock:^(NSNotification *notification) {
    NSRunningApplication *active = notification.userInfo[NSWorkspaceApplicationKey];
    if (active && ![active isEqual:munni]) previous = active;
  }];

  void (^finish)(bool) = ^(bool restore) {
    [workspace.notificationCenter removeObserver:observer];
    if (!restore || !previous || previous.terminated || [previous isEqual:munni] ||
        ![workspace.frontmostApplication isEqual:munni]) return;
    if (@available(macOS 14.0, *)) {
      [NSApp yieldActivationToApplication:previous];
      [previous activateFromApplication:munni options:0];
    } else {
      [previous activateWithOptions:0];
    }
  };
  return Napi::Function::New(info.Env(), [finish](const Napi::CallbackInfo& args) {
    finish(args[0].ToBoolean().Value());
  });
}

static Napi::Object init(Napi::Env env, Napi::Object exports) {
  exports.Set("track", Napi::Function::New(env, track));
  return exports;
}

NODE_API_MODULE(quick_focus, init)
