#include <napi/native_api.h>
#include <cstdint>
#include <string>
#include "cindy_agent_net.h"

namespace {
const napi_type_tag engineTag = {0x2175523aeaf04840ULL, 0xa4a1ce68932a912bULL};
bool engineObject(napi_env env, napi_value value) {
    bool matches = false;
    return napi_check_object_type_tag(env, value, &engineTag, &matches) == napi_ok && matches;
}
struct Handle {
    CindyAgentNetEngine *engine;
    void close() {
        if (engine) cindy_agent_net_destroy(engine);
        engine = nullptr;
    }
    ~Handle() { close(); }
};

napi_value fail(napi_env env) {
    napi_throw_error(env, nullptr, "AGENT_NET_ENGINE_UNAVAILABLE");
    return nullptr;
}

bool input(napi_env env, napi_value value, std::string &text) {
    size_t length = 0;
    if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok ||
        !length || length > 32 * 1024 * 1024) return false;
    text.resize(length);
    size_t written = 0;
    return napi_get_value_string_utf8(env, value, text.data(), length + 1, &written) == napi_ok &&
           written == length;
}

void finalize(napi_env, void *data, void *) { delete static_cast<Handle *>(data); }

// The wrapped object, its finalizer and the two methods share one Ark runtime thread.
napi_value create(napi_env env, napi_callback_info info) {
    napi_value arg, result;
    size_t count = 1;
    std::string bytes;
    if (napi_get_cb_info(env, info, &count, &arg, nullptr, nullptr) != napi_ok ||
        count != 1 || !input(env, arg, bytes) || napi_create_object(env, &result) != napi_ok) return fail(env);
    auto *handle = new Handle{cindy_agent_net_create(reinterpret_cast<const uint8_t *>(bytes.data()), bytes.size())};
    if (!handle->engine || napi_type_tag_object(env, result, &engineTag) != napi_ok ||
        napi_wrap(env, result, handle, finalize, nullptr, nullptr) != napi_ok) {
        delete handle;
        return fail(env);
    }
    return result;
}

napi_value command(napi_env env, napi_callback_info info) {
    napi_value args[2], result;
    size_t count = 2;
    std::string bytes;
    void *data = nullptr;
    if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok ||
        count != 2 || !engineObject(env, args[0]) || napi_unwrap(env, args[0], &data) != napi_ok || !data ||
        !input(env, args[1], bytes)) return fail(env);
    auto *handle = static_cast<Handle *>(data);
    if (!handle->engine) return fail(env);
    char *out = cindy_agent_net_command(handle->engine, reinterpret_cast<const uint8_t *>(bytes.data()), bytes.size());
    if (!out) return fail(env);
    const auto status = napi_create_string_utf8(env, out, NAPI_AUTO_LENGTH, &result);
    cindy_agent_net_free_string(out);
    return status == napi_ok ? result : fail(env);
}

napi_value destroy(napi_env env, napi_callback_info info) {
    napi_value arg, result;
    size_t count = 1;
    void *data = nullptr;
    if (napi_get_cb_info(env, info, &count, &arg, nullptr, nullptr) != napi_ok ||
        count != 1 || !engineObject(env, arg) || napi_unwrap(env, arg, &data) != napi_ok || !data) return fail(env);
    static_cast<Handle *>(data)->close();
    napi_get_undefined(env, &result);
    return result;
}

napi_value init(napi_env env, napi_value exports) {
    const napi_property_descriptor methods[] = {
        {"create", nullptr, create, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"command", nullptr, command, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"destroy", nullptr, destroy, nullptr, nullptr, nullptr, napi_default, nullptr}
    };
    if (napi_define_properties(env, exports, 3, methods) != napi_ok) return fail(env);
    return exports;
}
napi_module module = {1, 0, nullptr, init, "cindy_agent_net", nullptr, {0}};
}
extern "C" __attribute__((constructor)) void registerAgentNet() { napi_module_register(&module); }
