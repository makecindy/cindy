(function () {
  "use strict";
  if (typeof window === "undefined") return;
  var api = window.__cindyBridge__ !== undefined ? window.__cindyBridge__ : window.cindy;
  if (!api || typeof api !== "object") return;

  function isSkippedKey(key) {
    return key === "message" || key === "stack" || key === "__cindyBridgeError" ||
      key === "__proto__" || key === "constructor" || key === "prototype";
  }

  function rebuild(error) {
    if (!error || typeof error !== "object" || error instanceof Error) return error;
    if (error.__cindyBridgeError !== true) return error;
    var message = typeof error.message === "string" ? error.message : String(error.message == null ? "" : error.message);
    var rebuilt = new Error(message);
    var keys = Object.keys(error);
    for (var index = 0; index < keys.length; index += 1) {
      var key = keys[index];
      if (isSkippedKey(key)) continue;
      rebuilt[key] = error[key];
    }
    return rebuilt;
  }

  function wrap(value) {
    if (typeof value === "function") {
      return function wrapped() {
        var args = arguments;
        var result;
        try {
          result = value.apply(this, args);
        } catch (error) {
          throw rebuild(error);
        }
        if (result && typeof result.then === "function") {
          return result.then(undefined, function (error) { throw rebuild(error); });
        }
        return result;
      };
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      var wrappedObject = {};
      var keys = Object.keys(value);
      for (var index = 0; index < keys.length; index += 1) {
        var key = keys[index];
        wrappedObject[key] = wrap(value[key]);
      }
      return wrappedObject;
    }
    return value;
  }

  function shape(value) {
    if (!value || typeof value !== "object") return typeof value;
    if (Array.isArray(value)) return "array";
    var keys = Object.keys(value);
    var parts = [];
    for (var index = 0; index < keys.length; index += 1) {
      parts.push(keys[index] + ":" + shape(value[keys[index]]));
    }
    return "{" + parts.join(",") + "}";
  }

  var wrappedApi = wrap(api);
  var exposedApi = shape(wrappedApi) === shape(api) ? wrappedApi : api;
  try {
    Object.defineProperty(window, "cindy", {
      value: exposedApi, writable: false, configurable: false, enumerable: true,
    });
  } catch (error) {
    void error;
  }
})();
