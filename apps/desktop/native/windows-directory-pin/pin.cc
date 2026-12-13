#include <node_api.h>
#include <windows.h>
#include <winternl.h>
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

static napi_value fail(napi_env env) {
  napi_throw_error(env, "PRECONDITION_FAILED", "Cannot pin physical directory");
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

static HANDLE open_child(HANDLE parent, std::wstring& name, ULONG sharing) {
  using OpenFile = NTSTATUS (NTAPI*)(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK, ULONG, ULONG);
  static const auto open_file = reinterpret_cast<OpenFile>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtOpenFile"));
  if (!open_file || !simple_name(name)) return INVALID_HANDLE_VALUE;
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
  return rc < 0 ? INVALID_HANDLE_VALUE : handle;
}

static napi_value open_directory(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  bool leaf = false;
  std::wstring name;
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc < 2 ||
      napi_get_value_bool(env, args[1], &leaf) != napi_ok || !wide_string(env, args[0], name)) return fail(env);
  const DWORD sharing = FILE_SHARE_READ | (leaf ? 0 : FILE_SHARE_WRITE);
  HANDLE handle;
  if (argc == 3) {
    auto* parent = get_pin(env, args[2]);
    if (!parent || parent->handle == INVALID_HANDLE_VALUE) return fail(env);
    handle = open_child(parent->handle, name, sharing);
  } else {
    handle = CreateFileW(name.c_str(), FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, sharing, nullptr, OPEN_EXISTING,
                         FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, nullptr);
  }
  std::unique_ptr<Pin> pin(new Pin{handle});
  FILE_ATTRIBUTE_TAG_INFO attributes;
  if (pin->handle == INVALID_HANDLE_VALUE ||
      !GetFileInformationByHandleEx(pin->handle, FileAttributeTagInfo, &attributes, sizeof(attributes)) ||
      !(attributes.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) ||
      (attributes.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) return fail(env);
  napi_value result;
  if (napi_create_external(env, pin.get(), [](napi_env, void* data, void*) {
        delete static_cast<Pin*>(data);
      }, nullptr, &result) != napi_ok) return fail(env);
  pin.release();
  if (napi_type_tag_object(env, result, &pin_tag) != napi_ok) return fail(env);
  return result;
}

static napi_value close_directory(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg, result;
  if (napi_get_cb_info(env, info, &argc, &arg, nullptr, nullptr) != napi_ok || argc != 1) return fail(env);
  auto* pin = get_pin(env, arg);
  if (!pin) return fail(env);
  pin->close();
  napi_get_undefined(env, &result);
  return result;
}

static napi_value verify_directory(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3], result;
  uint64_t dev = 0, ino = 0;
  bool lossless = false;
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 3 ||
      napi_get_value_bigint_uint64(env, args[1], &dev, &lossless) != napi_ok || !lossless ||
      napi_get_value_bigint_uint64(env, args[2], &ino, &lossless) != napi_ok || !lossless || !ino) return fail(env);
  auto* pin = get_pin(env, args[0]);
  BY_HANDLE_FILE_INFORMATION entry;
  if (!pin || !GetFileInformationByHandle(pin->handle, &entry) ||
      (entry.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) || entry.dwVolumeSerialNumber != dev ||
      ((uint64_t(entry.nFileIndexHigh) << 32) | entry.nFileIndexLow) != ino) return fail(env);
  napi_get_undefined(env, &result);
  return result;
}

static napi_value replace_sibling(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4], result;
  std::wstring source, name;
  uint64_t inode = 0;
  bool lossless = false;
  bool replace_existing = true;
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || (argc != 3 && argc != 4) ||
      !wide_string(env, args[0], source) || !wide_string(env, args[1], name) ||
      !simple_name(name) ||
      napi_get_value_bigint_uint64(env, args[2], &inode, &lossless) != napi_ok || !lossless || !inode ||
      (argc == 4 && napi_get_value_bool(env, args[3], &replace_existing) != napi_ok)) return fail(env);
  Pin file{CreateFileW(source.c_str(), DELETE | FILE_READ_ATTRIBUTES, FILE_SHARE_READ, nullptr,
                       OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr)};
  BY_HANDLE_FILE_INFORMATION entry;
  if (file.handle == INVALID_HANDLE_VALUE || !GetFileInformationByHandle(file.handle, &entry) ||
      (entry.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) ||
      entry.nNumberOfLinks != 1 || ((uint64_t(entry.nFileIndexHigh) << 32) | entry.nFileIndexLow) != inode) return fail(env);
  using SetInfo = NTSTATUS (NTAPI*)(HANDLE, PIO_STATUS_BLOCK, PVOID, ULONG, FILE_INFORMATION_CLASS);
  const auto set_info = reinterpret_cast<SetInfo>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtSetInformationFile"));
  if (!set_info) return fail(env);
  const size_t bytes = name.size() * sizeof(wchar_t);
  std::vector<unsigned char> buffer(sizeof(FILE_RENAME_INFO) + bytes, 0);
  auto* rename = reinterpret_cast<FILE_RENAME_INFO*>(buffer.data());
  rename->ReplaceIfExists = replace_existing ? TRUE : FALSE;
  rename->FileNameLength = static_cast<DWORD>(bytes);
  memcpy(rename->FileName, name.data(), bytes);
  IO_STATUS_BLOCK status;
  constexpr auto file_rename_information = static_cast<FILE_INFORMATION_CLASS>(10);
  const auto rc = set_info(file.handle, &status, rename, static_cast<ULONG>(buffer.size()), file_rename_information);
  if (rc < 0) {
    if (!replace_existing && rc == static_cast<NTSTATUS>(0xC0000035)) {
      napi_throw_error(env, "EEXIST", "Target file already exists");
      return nullptr;
    }
    return fail(env);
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
    return fail(env);
  HWND window = FindWindowExW(HWND_MESSAGE, nullptr, L"Chrome_MessageWindow", profile.c_str());
  DWORD owner = 0;
  if (!window || !GetWindowThreadProcessId(window, &owner) || owner != pid ||
      FindWindowExW(HWND_MESSAGE, window, L"Chrome_MessageWindow", profile.c_str()))
    return fail(env);
  if (napi_create_bigint_uint64(env, reinterpret_cast<uintptr_t>(window), &result) != napi_ok)
    return fail(env);
  return result;
}

NAPI_MODULE_INIT() {
  const napi_property_descriptor properties[] = {
    {"profileWindow", nullptr, profile_window, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"open", nullptr, open_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"verify", nullptr, verify_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"replaceSibling", nullptr, replace_sibling, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"close", nullptr, close_directory, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  return napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties) == napi_ok ? exports : nullptr;
}
