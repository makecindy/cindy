#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <limits.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <node_api.h>

static napi_value throw_system_error(napi_env env, const char *operation) {
  int code = errno;
  char message[256];
  snprintf(message, sizeof(message), "%s: %s", operation, strerror(code));
  napi_throw_error(env, NULL, message);
  return NULL;
}

static napi_value throw_invalid_group(napi_env env) {
  napi_throw_error(env, NULL, "Invalid process group");
  return NULL;
}

static napi_value create_process_group(napi_env env, napi_callback_info info) {
  (void)info;
  if (setpgid(0, 0) != 0) return throw_system_error(env, "setpgid");
  pid_t pid = getpid();
  if (pid <= 1 || getpgrp() != pid) return throw_invalid_group(env);
  napi_value result;
  if (napi_create_uint32(env, (uint32_t)pid, &result) != napi_ok) return NULL;
  return result;
}

static napi_value join_process_group(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  double raw;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1 ||
      napi_get_value_double(env, argv[0], &raw) != napi_ok) {
    napi_throw_type_error(env, NULL, "Process group id must be a number");
    return NULL;
  }
  if (!(raw >= 2.0 && raw <= (double)INT_MAX) || (double)(uint32_t)raw != raw) {
    return throw_invalid_group(env);
  }
  pid_t pgid = (pid_t)(uint32_t)raw;
  if (setpgid(0, pgid) != 0) return throw_system_error(env, "join process group");
  if (getpgrp() != pgid) return throw_invalid_group(env);
  napi_value result;
  if (napi_create_uint32(env, (uint32_t)getpid(), &result) != napi_ok) return NULL;
  return result;
}

static napi_value kill_own_process_group(napi_env env, napi_callback_info info) {
  (void)info;
  pid_t pgid = getpgrp();
  if (pgid <= 1 || pgid != getpid()) return throw_invalid_group(env);
  if (kill(-pgid, SIGKILL) != 0) return throw_system_error(env, "kill");
  napi_value result;
  if (napi_get_undefined(env, &result) != napi_ok) return NULL;
  return result;
}

NAPI_MODULE_INIT() {
  napi_property_descriptor properties[] = {
    {"createProcessGroup", NULL, create_process_group, NULL, NULL, NULL, napi_default, NULL},
    {"joinProcessGroup", NULL, join_process_group, NULL, NULL, NULL, napi_default, NULL},
    {"killOwnProcessGroup", NULL, kill_own_process_group, NULL, NULL, NULL, napi_default, NULL},
  };
  if (napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties) != napi_ok) {
    return NULL;
  }
  return exports;
}
