#include <node_api.h>
#include <windows.h>
#include <winternl.h>
#include <cstdint>
#include <cstdio>
#include <memory>
#include <string>
#include <vector>

static const napi_type_tag pin_tag = { 0xf52f16af6f8b820cULL, 0x8acd47b342b5d231ULL };

struct Pin {
  HANDLE handle;
  ~Pin() { close(); }
  void close() {
    if (handle != INVALID_HANDLE_VALUE) {
      CloseHandle(handle);
      handle = INVALID_HANDLE_VALUE;
    }
  }
};

struct PinFailure {
  const char* stage;
  DWORD win32 = 0;
  bool has_win32 = false;
  NTSTATUS ntstatus = 0;
  bool has_ntstatus = false;
  ULONG reparse_tag = 0;
  bool has_reparse_tag = false;
  DWORD file_attributes = 0;
  bool has_file_attributes = false;
};

static std::string hex32(uint32_t value) {
  char buf[16];
  std::snprintf(buf, sizeof(buf), "0x%08x", value);
  return std::string(buf);
}

static napi_value fail(napi_env env, const PinFailure& info) {
  std::string message = "Cannot pin physical directory (stage=";
  message += info.stage;
  if (info.has_win32) {
    message += ", win32=";
    message += std::to_string(info.win32);
  }
  if (info.has_ntstatus) {
    message += ", ntstatus=";
    message += hex32(static_cast<uint32_t>(info.ntstatus));
  }
  if (info.has_reparse_tag) {
    message += ", reparseTag=";
    message += hex32(static_cast<uint32_t>(info.reparse_tag));
  }
  if (info.has_file_attributes) {
    message += ", attrs=";
    message += hex32(static_cast<uint32_t>(info.file_attributes));
  }
  message += ")";

  napi_value code = nullptr;
  napi_value msg = nullptr;
  napi_value err = nullptr;
  if (napi_create_string_utf8(env, "PRECONDITION_FAILED", NAPI_AUTO_LENGTH, &code) != napi_ok ||
      napi_create_string_utf8(env, message.c_str(), message.size(), &msg) != napi_ok ||
      napi_create_error(env, code, msg, &err) != napi_ok) {
    napi_throw_error(env, "PRECONDITION_FAILED", message.c_str());
    return nullptr;
  }

  napi_value prop = nullptr;
  if (napi_create_string_utf8(env, info.stage, NAPI_AUTO_LENGTH, &prop) == napi_ok) {
    napi_set_named_property(env, err, "pinStage", prop);
  }
  if (info.has_win32 && napi_create_uint32(env, info.win32, &prop) == napi_ok) {
    napi_set_named_property(env, err, "win32Error", prop);
  }
  if (info.has_ntstatus) {
    const std::string nt = hex32(static_cast<uint32_t>(info.ntstatus));
    if (napi_create_string_utf8(env, nt.c_str(), nt.size(), &prop) == napi_ok) {
      napi_set_named_property(env, err, "ntStatus", prop);
    }
  }
  if (info.has_reparse_tag) {
    const std::string tag = hex32(static_cast<uint32_t>(info.reparse_tag));
    if (napi_create_string_utf8(env, tag.c_str(), tag.size(), &prop) == napi_ok) {
      napi_set_named_property(env, err, "reparseTag", prop);
    }
  }
  if (info.has_file_attributes) {
    const std::string attrs = hex32(static_cast<uint32_t>(info.file_attributes));
    if (napi_create_string_utf8(env, attrs.c_str(), attrs.size(), &prop) == napi_ok) {
      napi_set_named_property(env, err, "fileAttributes", prop);
    }
  }

  napi_throw(env, err);
  return nullptr;
}

static bool wide_string(napi_env env, napi_value value, std::wstring& string) {
  size_t length;
  if (napi_get_value_string_utf16(env, value, nullptr, 0, &length) != napi_ok ||
      !length || length > 32767) return false;
  std::vector<char16_t> buffer(length + 1);
  if (napi_get_value_string_utf16(env, value, buffer.data(), buffer.size(), &length) != napi_ok) return false;
  string.assign(reinterpret_cast<const wchar_t*>(buffer.data()), length);
  return string.find(L'\0') == std::wstring::npos;
}

static Pin* get_pin(napi_env env, napi_value value) {
  bool matches = false;
  void* data = nullptr;
  if (napi_check_object_type_tag(env, value, &pin_tag, &matches) != napi_ok || !matches ||
      napi_get_value_external(env, value, &data) != napi_ok) return nullptr;
  return static_cast<Pin*>(data);
}

static bool simple_name(const std::wstring& name) {
  return name != L"." && name != L".." && name.find_first_of(L"/\\:") == std::wstring::npos;
}

static HANDLE open_child(HANDLE parent, std::wstring& name, ULONG sharing, PinFailure& failure) {
  using OpenFile = NTSTATUS (NTAPI*)(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK, ULONG, ULONG);
  static const auto open_file = reinterpret_cast<OpenFile>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtOpenFile"));
  if (!open_file) {
    failure = {"ntdll_missing"};
    return INVALID_HANDLE_VALUE;
  }
  if (!simple_name(name)) {
    failure = {"invalid_name"};
    return INVALID_HANDLE_VALUE;
  }
  UNICODE_STRING child{};
  child.Length = child.MaximumLength = static_cast<USHORT>(name.size() * sizeof(wchar_t));
  child.Buffer = &name[0];
  OBJECT_ATTRIBUTES attributes{};
  constexpr ULONG dont_reparse = 0x1000;
  InitializeObjectAttributes(&attributes, &child, OBJ_CASE_INSENSITIVE | dont_reparse, parent, nullptr);
  IO_STATUS_BLOCK status{};
  HANDLE handle = INVALID_HANDLE_VALUE;
  const auto rc = open_file(&handle, FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                            &attributes, &status, sharing,
                            FILE_OPEN_REPARSE_POINT | FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT);
  if (rc < 0) {
    failure = {"open_child", 0, false, rc, true};
    return INVALID_HANDLE_VALUE;
  }
  return handle;
}

static napi_value open_directory(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  bool leaf = false;
  std::wstring name;
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc < 2 ||
      napi_get_value_bool(env, args[1], &leaf) != napi_ok || !wide_string(env, args[0], name)) {
    return fail(env, {"open_args"});
  }
  const DWORD sharing = FILE_SHARE_READ | (leaf ? 0 : FILE_SHARE_WRITE);
  HANDLE handle = INVALID_HANDLE_VALUE;
  PinFailure open_failure{"open_root"};
  if (argc == 3) {
    auto* parent = get_pin(env, args[2]);
    if (!parent || parent->handle == INVALID_HANDLE_VALUE) return fail(env, {"invalid_parent_pin"});
    handle = open_child(parent->handle, name, sharing, open_failure);
  } else {
    handle = CreateFileW(name.c_str(), FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, sharing, nullptr, OPEN_EXISTING,
                         FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, nullptr);
    if (handle == INVALID_HANDLE_VALUE) {
      open_failure = {"open_root", GetLastError(), true};
    }
  }
  if (handle == INVALID_HANDLE_VALUE) return fail(env, open_failure);

  std::unique_ptr<Pin> pin(new Pin{handle});
  FILE_ATTRIBUTE_TAG_INFO attributes{};
  if (!GetFileInformationByHandleEx(pin->handle, FileAttributeTagInfo, &attributes, sizeof(attributes))) {
    return fail(env, {"attr_query", GetLastError(), true});
  }
  if (attributes.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) {
    return fail(env, {"attr_reparse", 0, false, 0, false, attributes.ReparseTag, true, attributes.FileAttributes, true});
  }
  if (!(attributes.FileAttributes & FILE_ATTRIBUTE_DIRECTORY)) {
    return fail(env, {"attr_not_dir", 0, false, 0, false, 0, false, attributes.FileAttributes, true});
  }
  napi_value result;
  if (napi_create_external(env, pin.get(), [](napi_env, void* data, void*) {
        delete static_cast<Pin*>(data);
      }, nullptr, &result) != napi_ok) return fail(env, {"napi_external"});
  pin.release();
  if (napi_type_tag_object(env, result, &pin_tag) != napi_ok) return fail(env, {"napi_tag"});
  return result;
}

static napi_value close_directory(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg, result;
  if (napi_get_cb_info(env, info, &argc, &arg, nullptr, nullptr) != napi_ok || argc != 1) return fail(env, {"close_args"});
  auto* pin = get_pin(env, arg);
  if (!pin) return fail(env, {"invalid_pin"});
  pin->close();
  napi_get_undefined(env, &result);
  return result;
}

static bool read_u64_id(napi_env env, napi_value value, uint64_t& out) {
  bool lossless = false;
  if (napi_get_value_bigint_uint64(env, value, &out, &lossless) == napi_ok && lossless) {
    return true;
  }
  int64_t signed_value = 0;
  if (napi_get_value_bigint_int64(env, value, &signed_value, &lossless) == napi_ok && lossless && signed_value < 0) {
    out = static_cast<uint64_t>(signed_value);
    return true;
  }
  return false;
}

static napi_value verify_directory(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3], result;
  uint64_t dev = 0, ino = 0;
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 3 ||
      !read_u64_id(env, args[1], dev) ||
      !read_u64_id(env, args[2], ino) || !ino) {
    return fail(env, {"verify_args"});
  }
  auto* pin = get_pin(env, args[0]);
  if (!pin || pin->handle == INVALID_HANDLE_VALUE) return fail(env, {"verify_pin"});
  BY_HANDLE_FILE_INFORMATION entry{};
  if (!GetFileInformationByHandle(pin->handle, &entry)) {
    return fail(env, {"verify_info", GetLastError(), true});
  }
  if (entry.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) {
    return fail(env, {"verify_reparse", 0, false, 0, false, 0, false, entry.dwFileAttributes, true});
  }
  if (entry.dwVolumeSerialNumber != dev ||
      ((uint64_t(entry.nFileIndexHigh) << 32) | entry.nFileIndexLow) != ino) {
    return fail(env, {"verify_identity"});
  }
  napi_get_undefined(env, &result);
  return result;
}

static napi_value replace_sibling(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4], result;
  std::wstring source, name;
  uint64_t inode = 0;
  bool replace_existing = true;
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || (argc != 3 && argc != 4) ||
      !wide_string(env, args[0], source) || !wide_string(env, args[1], name) ||
      !simple_name(name) ||
      !read_u64_id(env, args[2], inode) || !inode ||
      (argc == 4 && napi_get_value_bool(env, args[3], &replace_existing) != napi_ok)) {
    return fail(env, {"replace_args"});
  }
  HANDLE raw = CreateFileW(source.c_str(), DELETE | FILE_READ_ATTRIBUTES, FILE_SHARE_READ, nullptr,
                           OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (raw == INVALID_HANDLE_VALUE) return fail(env, {"replace_open", GetLastError(), true});
  Pin file{raw};
  BY_HANDLE_FILE_INFORMATION entry{};
  if (!GetFileInformationByHandle(file.handle, &entry)) {
    return fail(env, {"replace_info", GetLastError(), true});
  }
  if ((entry.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) ||
      entry.nNumberOfLinks != 1 || ((uint64_t(entry.nFileIndexHigh) << 32) | entry.nFileIndexLow) != inode) {
    return fail(env, {"replace_verify", 0, false, 0, false, 0, false, entry.dwFileAttributes, true});
  }
  using SetInfo = NTSTATUS (NTAPI*)(HANDLE, PIO_STATUS_BLOCK, PVOID, ULONG, FILE_INFORMATION_CLASS);
  const auto set_info = reinterpret_cast<SetInfo>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtSetInformationFile"));
  if (!set_info) return fail(env, {"ntdll_missing"});
  const size_t bytes = name.size() * sizeof(wchar_t);
  std::vector<unsigned char> buffer(sizeof(FILE_RENAME_INFO) + bytes, 0);
  auto* rename = reinterpret_cast<FILE_RENAME_INFO*>(buffer.data());
  rename->ReplaceIfExists = replace_existing ? TRUE : FALSE;
  rename->FileNameLength = static_cast<DWORD>(bytes);
  memcpy(rename->FileName, name.data(), bytes);
  IO_STATUS_BLOCK status{};
  constexpr auto file_rename_information = static_cast<FILE_INFORMATION_CLASS>(10);
  const auto rc = set_info(file.handle, &status, rename, static_cast<ULONG>(buffer.size()), file_rename_information);
  if (rc < 0) {
    if (!replace_existing && rc == static_cast<NTSTATUS>(0xC0000035)) {
      napi_throw_error(env, "EEXIST", "Target file already exists");
      return nullptr;
    }
    return fail(env, {"replace_rename", 0, false, rc, true});
  }
  napi_get_undefined(env, &result);
  return result;
}

static napi_value profile_window(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2], result;
  uint32_t pid = 0;
  std::wstring profile;
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 2 ||
      !wide_string(env, args[0], profile) || napi_get_value_uint32(env, args[1], &pid) != napi_ok || !pid)
    return fail(env, {"profile_window_args"});
  HWND window = FindWindowExW(HWND_MESSAGE, nullptr, L"Chrome_MessageWindow", profile.c_str());
  DWORD owner = 0;
  if (!window || !GetWindowThreadProcessId(window, &owner) || owner != pid ||
      FindWindowExW(HWND_MESSAGE, window, L"Chrome_MessageWindow", profile.c_str()))
    return fail(env, {"profile_window"});
  if (napi_create_bigint_uint64(env, reinterpret_cast<uintptr_t>(window), &result) != napi_ok)
    return fail(env, {"napi_bigint"});
  return result;
}

#include <atomic>
#include <cstring>

namespace shutdown_watch {
enum class Kind { query, cancel, confirm, loss };
enum class Vote { pending, allow, refuse, invalid };

struct Event {
  HANDLE handle = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  ~Event() { if (handle) CloseHandle(handle); }
  void signal() { SetEvent(handle); }
  bool set() const { return WaitForSingleObject(handle, 0) != WAIT_TIMEOUT; }
};

struct Request {
  Kind kind;
  std::string id;
  bool force;
  ULONGLONG deadline;
  Event done;
  std::atomic<Vote> vote{Vote::pending};
  Request(Kind type, uint64_t serial, bool critical, DWORD timeout)
      : kind(type), id(std::to_string(serial)), force(critical), deadline(GetTickCount64() + timeout) {}
  void settle(Vote next) {
    Vote expected = Vote::pending;
    if (vote.compare_exchange_strong(expected, next)) done.signal();
  }
};

using Ticket = std::shared_ptr<Request>;

static bool flag(napi_env env, napi_value value, const char* name, bool expected) {
  napi_value field;
  bool actual;
  return napi_get_named_property(env, value, name, &field) == napi_ok &&
    napi_get_value_bool(env, field, &actual) == napi_ok && actual == expected;
}

static Vote parse(napi_env env, napi_value value, Kind kind) {
  napi_value phase, failure;
  napi_valuetype type;
  char text[32];
  size_t size;
  if (!flag(env, value, "accepted", true) ||
      napi_get_named_property(env, value, "failureReason", &failure) != napi_ok ||
      napi_typeof(env, failure, &type) != napi_ok || type != napi_null ||
      napi_get_named_property(env, value, "phase", &phase) != napi_ok ||
      napi_get_value_string_utf8(env, phase, text, sizeof(text), &size) != napi_ok ||
      size >= sizeof(text) - 1) return Vote::invalid;
  const std::string state(text, size);
  const bool allow = kind == Kind::confirm || (kind == Kind::query && state == "querying");
  if (!flag(env, value, "allowShutdown", allow) ||
      !flag(env, value, "blockReasonRequired", kind == Kind::query && allow) ||
      !flag(env, value, "cleanExitRecorded", kind == Kind::confirm)) return Vote::invalid;
  if (kind == Kind::query && state == "refused") return Vote::refuse;
  return state == (kind == Kind::query ? "querying" : kind == Kind::confirm ? "drained" : "running")
    ? Vote::allow : Vote::invalid;
}

static void discard_exception(napi_env env) {
  bool pending;
  napi_value ignored;
  if (napi_is_exception_pending(env, &pending) == napi_ok && pending)
    napi_get_and_clear_last_exception(env, &ignored);
}

struct Resolver {
  std::weak_ptr<Request> request;
  bool success;
};

static napi_value settle(napi_env env, napi_callback_info info) {
  size_t count = 1;
  napi_value value;
  void* data;
  if (napi_get_cb_info(env, info, &count, &value, nullptr, &data) == napi_ok) {
    auto* resolver = static_cast<Resolver*>(data);
    if (auto req = resolver->request.lock()) {
      if (req->vote == Vote::pending && GetTickCount64() < req->deadline)
        req->settle(resolver->success && count ? parse(env, value, req->kind) : Vote::invalid);
    }
    discard_exception(env);
  }
  return nullptr;
}

static bool resolver(napi_env env, const Ticket& request, bool success, napi_value* out) {
  auto* data = new Resolver{request, success};
  if (napi_create_function(env, "settle", NAPI_AUTO_LENGTH, settle, data, out) == napi_ok &&
      napi_add_finalizer(env, *out, data, [](napi_env, void* ptr, void*) {
        delete static_cast<Resolver*>(ptr);
      }, nullptr, nullptr) == napi_ok) return true;
  delete data;
  return false;
}

static bool notify(napi_env env, napi_value callback, const Ticket& req) {
  napi_value raw, receiver, result;
  if (napi_create_object(env, &raw) != napi_ok || napi_get_undefined(env, &receiver) != napi_ok) return false;
  auto text = [&](const char* key, const char* string) {
    napi_value v;
    return napi_create_string_utf8(env, string, NAPI_AUTO_LENGTH, &v) == napi_ok &&
      napi_set_named_property(env, raw, key, v) == napi_ok;
  };
  auto boolean = [&](const char* key, bool b) {
    napi_value v;
    return napi_get_boolean(env, b, &v) == napi_ok && napi_set_named_property(env, raw, key, v) == napi_ok;
  };
  const auto kind = req->kind;
  if (kind == Kind::loss) {
    if (!text("type", "source-error") || !text("code", "shutdown-watcher-lost")) return false;
  } else {
    if (!text("type", kind == Kind::query ? "query" : kind == Kind::cancel ? "cancel" : "confirm") ||
        !text("queryId", req->id.c_str()) ||
        (kind == Kind::query && !boolean("endsSession", false)) ||
        (kind != Kind::cancel && !boolean("force", req->force))) return false;
  }
  bool promise;
  if (napi_call_function(env, receiver, callback, 1, &raw, &result) != napi_ok ||
      napi_is_promise(env, result, &promise) != napi_ok) return false;
  if (!promise) {
    req->settle(parse(env, result, kind));
    return true;
  }
  napi_value then, args[2], ignored;
  return resolver(env, req, true, &args[0]) && resolver(env, req, false, &args[1]) &&
    napi_get_named_property(env, result, "then", &then) == napi_ok &&
    napi_call_function(env, result, then, 2, args, &ignored) == napi_ok;
}

struct Watch {
  Event ready, stop, teardown;
  std::wstring reason;
  napi_threadsafe_function channel = nullptr;
  HANDLE thread = nullptr;
  std::atomic<bool> started{false};
  bool hooked = false;
  HWND window = nullptr;
  std::atomic<bool> broken{false};
  bool busy = false, closing = false, blocked = false, terminal = false, released = false;
  uint64_t serial = 0;
  Vote active = Vote::pending;
  DWORD flags = 0;

  ~Watch() { if (thread) CloseHandle(thread); }

  bool send(const Ticket& req) {
    if (released) return false;
    auto* queued = new Ticket(req);
    const auto status = napi_call_threadsafe_function(channel, queued, napi_tsfn_nonblocking);
    if (status == napi_ok) return true;
    if (status == napi_closing) released = true;
    delete queued;
    return false;
  }

  Vote ask(Kind kind, LPARAM bits) {
    const DWORD budget = kind == Kind::confirm ? 4500 : 1200;
    auto req = std::make_shared<Request>(kind, serial, (bits & ENDSESSION_CRITICAL) != 0, budget);
    if (!req->done.handle || stop.set() || !send(req)) return Vote::invalid;
    HANDLE signals[] = {teardown.handle, req->done.handle, stop.handle};
    const DWORD count = kind == Kind::confirm ? 2 : 3;
    DWORD result;
    busy = true;
    for (;;) {
      const auto now = GetTickCount64();
      if (now >= req->deadline || broken) { result = WAIT_TIMEOUT; break; }
      result = MsgWaitForMultipleObjectsEx(count, signals, static_cast<DWORD>(req->deadline - now),
        QS_SENDMESSAGE, MWMO_INPUTAVAILABLE);
      if (result != WAIT_OBJECT_0 + count) break;
      MSG message;
      PeekMessageW(&message, nullptr, 0, 0, PM_NOREMOVE | PM_QS_SENDMESSAGE);
    }
    busy = false;
    if (broken || result != WAIT_OBJECT_0 + 1 || GetTickCount64() >= req->deadline ||
        (kind != Kind::confirm && stop.set())) return Vote::invalid;
    return req->vote.load();
  }

  void lose() {
    if (broken.exchange(true)) return;
    if (!stop.set()) send(std::make_shared<Request>(Kind::loss, serial, false, 0));
  }

  void unblock() {
    if (blocked && !ShutdownBlockReasonDestroy(window)) lose();
    blocked = false;
  }

  LRESULT session(UINT message, WPARAM end, LPARAM bits) {
    if (stop.set() || broken || terminal) return FALSE;
    if (busy) { lose(); return FALSE; }
    const DWORD scope = static_cast<DWORD>(bits) & (ENDSESSION_LOGOFF | ENDSESSION_CLOSEAPP);
    if (message == WM_QUERYENDSESSION) {
      if (active != Vote::pending) {
        lose();
        unblock();
        return FALSE;
      }
      if (!ShutdownBlockReasonCreate(window, reason.c_str())) {
        lose();
        return FALSE;
      }
      blocked = true;
      flags = scope;
      ++serial;
      active = ask(Kind::query, bits);
      if (active == Vote::allow) return TRUE;
      if (active != Vote::refuse) lose();
      unblock();
      return FALSE;
    }
    if (active == Vote::pending || flags != scope ||
        (end && (end != TRUE || active != Vote::allow || !GetSystemMetrics(SM_SHUTTINGDOWN)))) {
      lose();
    } else {
      terminal = end != FALSE;
      active = Vote::pending;
      if (ask(terminal ? Kind::confirm : Kind::cancel, bits) != Vote::allow) lose();
    }
    unblock();
    return 0;
  }
};

static thread_local Watch* current = nullptr;

static LRESULT CALLBACK procedure(HWND hwnd, UINT message, WPARAM w, LPARAM l) {
  auto* watch = current;
  if (watch && watch->window == hwnd) {
    if (message == WM_QUERYENDSESSION || message == WM_ENDSESSION)
      return watch->session(message, w, l);
    if (message == WM_CLOSE) return 0;
    if (message == WM_DESTROY && !watch->closing) {
      watch->window = nullptr;
      watch->blocked = false;
      watch->lose();
      watch->stop.signal();
    }
  }
  if (message == WM_QUERYENDSESSION) return FALSE;
  return DefWindowProcW(hwnd, message, w, l);
}

static DWORD WINAPI monitor(void* data) {
  auto& watch = *static_cast<Watch*>(data);
  std::wstring name = L"Cindy.Host.Shutdown." + std::to_wstring(GetCurrentThreadId());
  WNDCLASSW cls{};
  cls.lpfnWndProc = procedure;
  cls.hInstance = GetModuleHandleW(nullptr);
  cls.lpszClassName = name.c_str();
  const ATOM atom = RegisterClassW(&cls);
  if (atom) {
    current = &watch;
    watch.window = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, name.c_str(), L"", WS_POPUP,
      0, 0, 0, 0, nullptr, nullptr, cls.hInstance, nullptr);
  }
  watch.started = watch.window != nullptr;
  watch.ready.signal();
  if (watch.window) {
    while (!watch.stop.set()) {
      const auto result = MsgWaitForMultipleObjectsEx(1, &watch.stop.handle, INFINITE, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
      if (result == WAIT_OBJECT_0) break;
      if (result != WAIT_OBJECT_0 + 1) { watch.lose(); break; }
      MSG msg;
      while (!watch.stop.set() && PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
        if (msg.message == WM_QUIT) {
          watch.lose();
          watch.stop.signal();
          break;
        }
        if (msg.message != WM_QUERYENDSESSION && msg.message != WM_ENDSESSION) DispatchMessageW(&msg);
      }
    }
    watch.closing = true;
    watch.unblock();
    if (watch.window) DestroyWindow(watch.window);
  }
  if (atom) UnregisterClassW(name.c_str(), cls.hInstance);
  current = nullptr;
  if (!watch.released) napi_release_threadsafe_function(watch.channel, napi_tsfn_release);
  return 0;
}

static void dispatch(napi_env env, napi_value callback, void* context, void* data) {
  std::unique_ptr<Ticket> item(static_cast<Ticket*>(data));
  if (!env || !callback) return;
  auto& req = *item;
  auto* watch = static_cast<Watch*>(context);
  if (req->kind != Kind::loss && (watch->broken || watch->stop.set() || GetTickCount64() >= req->deadline)) {
    req->settle(Vote::invalid);
    return;
  }
  if (!notify(env, callback, req)) req->settle(Vote::invalid);
  discard_exception(env);
}

using Owner = std::shared_ptr<Watch>;
using Link = std::weak_ptr<Watch>;

static void shutdown(void* data) {
  auto* watch = static_cast<Watch*>(data);
  watch->hooked = false;
  watch->teardown.signal();
  watch->stop.signal();
  if (watch->thread) WaitForSingleObject(watch->thread, INFINITE);
}

static void finalize(napi_env env, void* data, void*) {
  std::unique_ptr<Owner> owner(static_cast<Owner*>(data));
  auto* watch = owner->get();
  if (watch->hooked) napi_remove_env_cleanup_hook(env, shutdown, watch);
  shutdown(watch);
}

static napi_value close(napi_env env, napi_callback_info info) {
  void* data;
  if (napi_get_cb_info(env, info, nullptr, nullptr, nullptr, &data) == napi_ok)
    if (auto watch = static_cast<Link*>(data)->lock()) watch->stop.signal();
  return nullptr;
}

static void drop(napi_env, void* data, void*) {
  std::unique_ptr<Link> link(static_cast<Link*>(data));
  if (auto watch = link->lock()) watch->stop.signal();
}

static napi_value set_shutdown_priority(napi_env env, napi_callback_info info) {
  size_t count = 1;
  napi_value arg, result;
  uint32_t level = 0;
  if (napi_get_cb_info(env, info, &count, &arg, nullptr, nullptr) != napi_ok || count != 1 ||
      napi_get_value_uint32(env, arg, &level) != napi_ok || level < 0x100 || level > 0x3FF) {
    napi_throw_range_error(env, "ERR_OUT_OF_RANGE", "Shutdown priority level must be in [0x100, 0x3FF]");
    return nullptr;
  }
  const BOOL ok = SetProcessShutdownParameters(static_cast<DWORD>(level), 0);
  if (napi_get_boolean(env, ok != FALSE, &result) != napi_ok) return nullptr;
  return result;
}

static napi_value create(napi_env env, napi_callback_info info) {
  auto watch = std::make_shared<Watch>();
  size_t count = 1;
  napi_value options, reason, callback, label, object, method;
  napi_valuetype type;
  if (napi_get_cb_info(env, info, &count, &options, nullptr, nullptr) != napi_ok || count != 1 ||
      napi_get_named_property(env, options, "blockReason", &reason) != napi_ok ||
      !wide_string(env, reason, watch->reason) || watch->reason.size() > 255 ||
      watch->reason.find_first_not_of(L" \t\r\n") == std::wstring::npos ||
      napi_get_named_property(env, options, "onEvent", &callback) != napi_ok ||
      napi_typeof(env, callback, &type) != napi_ok || type != napi_function) {
    napi_throw_type_error(env, nullptr, "Expected shutdown blockReason and onEvent");
    return nullptr;
  }
  auto unavailable = [&]() -> napi_value {
    napi_throw_error(env, "SHUTDOWN_WATCHER_UNAVAILABLE", "Cannot start shutdown watcher");
    return nullptr;
  };
  if (!watch->ready.handle || !watch->stop.handle || !watch->teardown.handle ||
      napi_create_string_utf8(env, "shutdown", NAPI_AUTO_LENGTH, &label) != napi_ok ||
      napi_create_object(env, &object) != napi_ok) return unavailable();
  auto link = std::make_unique<Link>(watch);
  if (napi_create_function(env, "close", NAPI_AUTO_LENGTH, close, link.get(), &method) != napi_ok ||
      napi_add_finalizer(env, method, link.get(), drop, nullptr, nullptr) != napi_ok) return unavailable();
  link.release();
  if (napi_set_named_property(env, object, "close", method) != napi_ok) return unavailable();
  auto owner = std::make_unique<Owner>(watch);
  if (napi_create_threadsafe_function(env, callback, nullptr, label, 4, 1, owner.get(), finalize,
      watch.get(), dispatch, &watch->channel) != napi_ok) return unavailable();
  owner.release();
  if (napi_unref_threadsafe_function(env, watch->channel) == napi_ok &&
      napi_add_env_cleanup_hook(env, shutdown, watch.get()) == napi_ok) {
    watch->hooked = true;
    watch->thread = CreateThread(nullptr, 0, monitor, watch.get(), 0, nullptr);
  }
  if (!watch->thread) {
    napi_release_threadsafe_function(watch->channel, napi_tsfn_abort);
    return unavailable();
  }
  if (WaitForSingleObject(watch->ready.handle, 1500) != WAIT_OBJECT_0 || !watch->started) {
    watch->stop.signal();
    return unavailable();
  }
  SetProcessShutdownParameters(0x200, 0);
  return object;
}
}

NAPI_MODULE_INIT() {
  const napi_property_descriptor properties[] = {
    {"createShutdownWatcher", nullptr, shutdown_watch::create, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"setShutdownPriority", nullptr, shutdown_watch::set_shutdown_priority, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"profileWindow", nullptr, profile_window, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"open", nullptr, open_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"verify", nullptr, verify_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"replaceSibling", nullptr, replace_sibling, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"close", nullptr, close_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  return napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties) == napi_ok ? exports : nullptr;
}
